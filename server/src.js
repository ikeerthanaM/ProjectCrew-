import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import {createClient} from '@supabase/supabase-js';
import {z} from 'zod';
import {computeTeamProfile,evaluateTeamMatch,compareTeamSuggestions} from '../client/src/teamMatching.js';
import {
  computeTenureOverlap,
  classifyRatingTargets,
  kickVoteThreshold,
  evaluateKickTally,
  evaluateCloseVotes,
  MIN_RATED_PROJECTS_FOR_PUBLIC_RATING,
  redactProfileForViewer,
  redactTeamProfileForViewer,
  redactTeamMatchForViewer
} from '../client/src/projectGovernance.js';
import {
  isValidE2EEEnvelope,
  isValidPublicKeyJwk,
  sanitizePublicKeyJwk,
  isValidWrappedPrivateKeyBundle,
  computeKeyFingerprint,
  MAX_E2EE_ENVELOPE_CHARS
} from '../client/src/e2ee.js';

const app=express();
app.set('trust proxy',1);

const allowedOrigins=new Set(
  [process.env.WEB_ORIGIN,process.env.CLIENT_URL,'http://localhost:3000']
    .filter(Boolean)
    .map(value=>value.trim().replace(/\/+$/,''))
);
app.use(cors({
  origin(origin,callback){
    if(!origin)return callback(null,true);
    const normalized=origin.replace(/\/+$/,'');
    if(allowedOrigins.has(normalized))return callback(null,true);
    return callback(null,false);
  }
}));
app.use(express.json({limit:'300kb'}));

function looksLikeSupabaseKey(value){
  const v=(value||'').trim();
  return /^sb_(publishable|secret)_[A-Za-z0-9._-]{10,}$/.test(v)||/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v);
}

function isValidHttpUrl(value){
  try{
    const parsed=new URL(value);
    return parsed.protocol==='https:'||parsed.protocol==='http:';
  }catch{
    return false;
  }
}

function isSupabaseFetchError(err){
  if(!err)return false;
  const name=String(err.name||'');
  const msg=String(err.message||'').toLowerCase();
  const details=String(err.details||'').toLowerCase();
  const code=String(err.code||err.cause?.code||'').toUpperCase();
  if(name==='AuthRetryableFetchError')return true;
  if(msg.includes('fetch failed')||details.includes('fetch failed'))return true;
  if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','ERR_TLS_CERT_ALTNAME_INVALID'].includes(code))return true;
  if(err.cause&&isSupabaseFetchError(err.cause))return true;
  return false;
}

function formatSupabaseUnavailableMessage(err){
  const code=String(err?.cause?.code||err?.code||'').toUpperCase();
  const text=`${err?.details||''} ${err?.message||''}`.toUpperCase();
  if(code==='ENOTFOUND'||code==='EAI_AGAIN'||text.includes('ENOTFOUND')||text.includes('EAI_AGAIN')){
    return 'Cannot reach the configured Supabase project (DNS lookup failed). The project may be paused or deleted, or SUPABASE_URL may be incorrect. You can also try the interactive demo.';
  }
  if(code==='ECONNREFUSED'||text.includes('ECONNREFUSED')){
    return 'Connection to Supabase was refused. Check SUPABASE_URL and ensure the Supabase service is running. You can also try the interactive demo.';
  }
  if(code==='ETIMEDOUT'||code==='UND_ERR_CONNECT_TIMEOUT'||text.includes('ETIMEDOUT')||text.includes('CONNECT_TIMEOUT')){
    return 'Connection to Supabase timed out. Check your Supabase project status or try the interactive demo.';
  }
  return 'Unable to reach Supabase right now. Check that SUPABASE_URL and your Supabase project are active, or try the interactive demo.';
}

const SUPABASE_URL=(process.env.SUPABASE_URL||'').trim();
const SUPABASE_SERVICE_ROLE_KEY=(process.env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
const RAW_PUBLIC_KEY=(process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY||'').trim();
const SUPABASE_AUTH_KEY=(looksLikeSupabaseKey(RAW_PUBLIC_KEY)?RAW_PUBLIC_KEY:SUPABASE_SERVICE_ROLE_KEY).trim();
const SUPABASE_CONFIG_VALID=Boolean(SUPABASE_URL&&isValidHttpUrl(SUPABASE_URL)&&SUPABASE_SERVICE_ROLE_KEY);

const supabase=SUPABASE_CONFIG_VALID
  ? createClient(SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,{auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}})
  : null;

function createAuthClient(key=SUPABASE_AUTH_KEY){
  if(!SUPABASE_CONFIG_VALID||!key)return null;
  return createClient(SUPABASE_URL,key,{
    auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}
  });
}

async function runAuthAction(action){
  const primary=createAuthClient(SUPABASE_AUTH_KEY);
  const result=await action(primary);
  const msg=(result?.error?.message||'').toLowerCase();
  if(result?.error&&msg.includes('invalid api key')&&SUPABASE_AUTH_KEY!==SUPABASE_SERVICE_ROLE_KEY&&SUPABASE_SERVICE_ROLE_KEY){
    return action(createAuthClient(SUPABASE_SERVICE_ROLE_KEY));
  }
  return result;
}

// Lightweight in-memory rate limiter for auth endpoints
const rateBuckets=new Map();
function rateLimit(keyPrefix,maxRequests,windowMs){
  return (req,res,next)=>{
    const ip=String(req.ip||req.socket?.remoteAddress||'unknown');
    const actor=req.userId?`u:${req.userId}`:`ip:${ip}`;
    const key=`${keyPrefix}:${actor}`;
    const now=Date.now();
    const entry=rateBuckets.get(key);
    if(!entry||now>entry.resetAt){
      rateBuckets.set(key,{count:1,resetAt:now+windowMs});
      if(rateBuckets.size>2000){
        for(const [bucketKey,bucket] of rateBuckets){
          if(now>bucket.resetAt)rateBuckets.delete(bucketKey);
        }
      }
      return next();
    }
    if(entry.count>=maxRequests){
      return fail(res,429,'Too many attempts. Please wait a few minutes and try again.');
    }
    entry.count+=1;
    return next();
  };
}

const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const fail=(res,status,message,extra={})=>res.status(status).json({error:message,...extra});

const clampStars=(value,fallback)=>{
  const n=Math.round(Number(value));
  if(!Number.isFinite(n)||n<1||n>5)return fallback;
  return n;
};

const parseLegacyRating=(specs,fallback)=>{
  if(!Array.isArray(specs))return fallback;
  const marker=specs.find(item=>typeof item==='string'&&/^rating:[1-5]$/.test(item));
  return marker?Number(marker.split(':')[1]):fallback;
};

const isMissingColumnError=err=>{
  const code=String(err?.code||'');
  const msg=String(err?.message||'').toLowerCase();
  return code==='42703'||code==='PGRST204'||msg.includes('does not exist')||msg.includes('could not find the');
};

const isMissingTableError=err=>{
  const code=String(err?.code||'');
  const msg=String(err?.message||'').toLowerCase();
  return code==='42P01'||code==='PGRST205'||msg.includes('could not find the table')||(msg.includes('relation')&&msg.includes('does not exist'));
};

const isCheckViolationError=err=>String(err?.code||'')==='23514';

// Bounded server-memory fallback for project/invite/direct chat, blocks, E2EE keys, & governance votes
const memoryProjectMessages=new Map();
const memoryInviteMessages=new Map();
const memoryDirectConversations=new Map();
const memoryDirectMessages=new Map();
const memoryUserBlocks=new Map();
const memoryUserChatKeys=new Map();
const memoryRoomKeys=new Map();
const memoryRoomMinKeyVersion=new Map();
const memoryCloseVotes=new Map();
const memoryKickProposals=new Map();
const memoryLeftReasons=new Map();
const memoryJoinRequestMeta=new Map();
const memoryJoinRequestMetaByPair=new Map();
const memoryApprovedProposalInvites=new Set();
const MAX_MEMORY_PROJECTS=200;
const MAX_MEMORY_MESSAGES_PER_PROJECT=500;
const MAX_MEMORY_LEFT_REASONS=1000;
const MAX_MEMORY_KEY_USERS=2000;

function trimMap(map,maxSize){
  while(map.size>=maxSize){
    const oldest=map.keys().next().value;
    if(oldest===undefined)break;
    map.delete(oldest);
  }
}

function recordJoinRequestMeta(requestId,projectId,candidateId,origin,proposedBy=null){
  const meta={origin:origin==='proposal'?'proposal':'applicant',proposedBy:proposedBy||null};
  if(requestId){
    trimMap(memoryJoinRequestMeta,MAX_MEMORY_LEFT_REASONS);
    memoryJoinRequestMeta.set(requestId,meta);
  }
  if(projectId&&candidateId){
    trimMap(memoryJoinRequestMetaByPair,MAX_MEMORY_LEFT_REASONS);
    memoryJoinRequestMetaByPair.set(`${projectId}:${candidateId}`,meta);
  }
}

function resolveJoinRequestOrigin(reqRow,projectId){
  if(reqRow?.origin==='proposal'||reqRow?.origin==='applicant')return reqRow.origin;
  const byId=reqRow?.id?memoryJoinRequestMeta.get(reqRow.id):null;
  if(byId?.origin)return byId.origin;
  const byPair=reqRow?.candidate_id?memoryJoinRequestMetaByPair.get(`${projectId}:${reqRow.candidate_id}`):null;
  if(byPair?.origin)return byPair.origin;
  return 'applicant';
}

function resolveJoinRequestProposer(reqRow,projectId){
  if(reqRow?.proposed_by)return reqRow.proposed_by;
  const byId=reqRow?.id?memoryJoinRequestMeta.get(reqRow.id):null;
  if(byId?.proposedBy)return byId.proposedBy;
  const byPair=reqRow?.candidate_id?memoryJoinRequestMetaByPair.get(`${projectId}:${reqRow.candidate_id}`):null;
  return byPair?.proposedBy||null;
}

function recordMemoryLeftReason(projectId,profileId,reason){
  const key=`${projectId}:${profileId}`;
  if(!memoryLeftReasons.has(key))trimMap(memoryLeftReasons,MAX_MEMORY_LEFT_REASONS);
  memoryLeftReasons.set(key,reason);
}

async function loadProjectMemberRows(projectIds){
  const ids=Array.isArray(projectIds)?projectIds.filter(Boolean):[projectIds].filter(Boolean);
  if(!ids.length)return [];
  let res=await supabase
    .from('project_members')
    .select('project_id,profile_id,joined_at,left_at,left_reason')
    .in('project_id',ids)
    .order('joined_at',{ascending:true});
  if(res.error&&isMissingColumnError(res.error)){
    res=await supabase
      .from('project_members')
      .select('project_id,profile_id,joined_at,left_at')
      .in('project_id',ids)
      .order('joined_at',{ascending:true});
  }
  if(res.error)throw res.error;
  return (res.data||[]).map(r=>({
    ...r,
    left_reason:r.left_reason||(r.left_at?(memoryLeftReasons.get(`${r.project_id}:${r.profile_id}`)||'left'):null)
  }));
}

async function markMemberLeft(projectId,profileId,reason='left'){
  const leftAt=new Date().toISOString();
  recordMemoryLeftReason(projectId,profileId,reason);
  let res=await supabase
    .from('project_members')
    .update({left_at:leftAt,left_reason:reason})
    .eq('project_id',projectId)
    .eq('profile_id',profileId);
  if(res.error&&isMissingColumnError(res.error)){
    res=await supabase
      .from('project_members')
      .update({left_at:leftAt})
      .eq('project_id',projectId)
      .eq('profile_id',profileId);
  }
  if(res.error)throw res.error;
  return leftAt;
}

// --- Unanimous close votes storage (Supabase primary + write-through memory backup) ---
async function getCloseVotesMap(projectId){
  const memBucket=memoryCloseVotes.get(projectId);
  const memMap=memBucket?Object.fromEntries(memBucket.entries()):{};
  const {data,error}=await supabase
    .from('project_close_votes')
    .select('voter_id,mode')
    .eq('project_id',projectId);
  if(error){
    if(!isMissingTableError(error)){
      console.warn('getCloseVotesMap fallback:',error.code||error.message);
    }
    return memMap;
  }
  const dbMap=Object.fromEntries((data||[]).map(r=>[r.voter_id,r.mode]));
  return Object.keys(dbMap).length?dbMap:memMap;
}

async function setCloseVote(projectId,voterId,mode){
  if(mode==='cancel'){
    const bucket=memoryCloseVotes.get(projectId);
    if(bucket)bucket.delete(voterId);
    const {error}=await supabase
      .from('project_close_votes')
      .delete()
      .eq('project_id',projectId)
      .eq('voter_id',voterId);
    if(error&&!isMissingTableError(error))throw error;
    return;
  }
  if(!memoryCloseVotes.has(projectId)){
    trimMap(memoryCloseVotes,MAX_MEMORY_PROJECTS);
    memoryCloseVotes.set(projectId,new Map());
  }
  memoryCloseVotes.get(projectId).set(voterId,mode);
  const {error}=await supabase
    .from('project_close_votes')
    .upsert({project_id:projectId,voter_id:voterId,mode},{onConflict:'project_id,voter_id'});
  if(error&&!isMissingTableError(error))throw error;
}

async function clearCloseVotes(projectId){
  memoryCloseVotes.delete(projectId);
  const {error}=await supabase.from('project_close_votes').delete().eq('project_id',projectId);
  if(error&&!isMissingTableError(error))throw error;
}

async function removeMemberCloseVote(projectId,voterId){
  await setCloseVote(projectId,voterId,'cancel').catch(()=>{});
}

// --- 3/5 majority kick proposals storage (Supabase primary + memory fallback) ---
async function listActiveKickProposals(projectId){
  const {data,error}=await supabase
    .from('project_kick_proposals')
    .select('id,project_id,target_id,initiated_by,reason,status,created_at,resolved_at,votes:project_kick_votes(voter_id,approve)')
    .eq('project_id',projectId)
    .eq('status','voting')
    .order('created_at',{ascending:true});
  if(error){
    if(isMissingTableError(error)){
      return (memoryKickProposals.get(projectId)||[])
        .filter(p=>p.status==='voting')
        .map(p=>({...p,votesMap:{...(p.votesMap||{})}}));
    }
    throw error;
  }
  return (data||[]).map(p=>({
    ...p,
    votesMap:Object.fromEntries((p.votes||[]).map(v=>[v.voter_id,Boolean(v.approve)]))
  }));
}

async function insertKickProposal(projectId,targetId,initiatedBy,reason){
  const {data,error}=await supabase
    .from('project_kick_proposals')
    .insert({project_id:projectId,target_id:targetId,initiated_by:initiatedBy,reason:reason||'',status:'voting'})
    .select('id,project_id,target_id,initiated_by,reason,status,created_at,resolved_at')
    .single();
  if(error){
    if(isMissingTableError(error)){
      if(!memoryKickProposals.has(projectId)){
        trimMap(memoryKickProposals,MAX_MEMORY_PROJECTS);
        memoryKickProposals.set(projectId,[]);
      }
      const entry={
        id:crypto.randomUUID(),
        project_id:projectId,
        target_id:targetId,
        initiated_by:initiatedBy,
        reason:reason||'',
        status:'voting',
        created_at:new Date().toISOString(),
        resolved_at:null,
        votesMap:{[initiatedBy]:true}
      };
      memoryKickProposals.get(projectId).push(entry);
      return {...entry,votesMap:{...entry.votesMap}};
    }
    throw error;
  }
  const {error:ve}=await supabase
    .from('project_kick_votes')
    .upsert({proposal_id:data.id,voter_id:initiatedBy,approve:true},{onConflict:'proposal_id,voter_id'});
  if(ve&&!isMissingTableError(ve))throw ve;
  return {...data,votesMap:{[initiatedBy]:true}};
}

async function saveKickVote(projectId,proposalId,voterId,approve){
  const {error}=await supabase
    .from('project_kick_votes')
    .upsert({proposal_id:proposalId,voter_id:voterId,approve:Boolean(approve)},{onConflict:'proposal_id,voter_id'});
  if(error){
    if(isMissingTableError(error)){
      const list=memoryKickProposals.get(projectId)||[];
      const target=list.find(p=>p.id===proposalId&&p.status==='voting');
      if(target)target.votesMap={...(target.votesMap||{}),[voterId]:Boolean(approve)};
      return;
    }
    throw error;
  }
}

async function resolveKickProposalStatus(projectId,proposalId,status){
  const resolvedAt=new Date().toISOString();
  const list=memoryKickProposals.get(projectId)||[];
  const local=list.find(p=>p.id===proposalId);
  if(local){local.status=status;local.resolved_at=resolvedAt;}
  const {error}=await supabase
    .from('project_kick_proposals')
    .update({status,resolved_at:resolvedAt})
    .eq('id',proposalId)
    .eq('project_id',projectId);
  if(error&&!isMissingTableError(error))throw error;
}

async function cleanupKickVotesForDepartedMember(projectId,profileId){
  const active=await listActiveKickProposals(projectId).catch(()=>[]);
  for(const prop of active){
    if(prop.target_id===profileId){
      await resolveKickProposalStatus(projectId,prop.id,'cancelled').catch(()=>{});
      continue;
    }
    const localList=memoryKickProposals.get(projectId)||[];
    const local=localList.find(p=>p.id===prop.id);
    if(local?.votesMap)delete local.votesMap[profileId];
    const {error}=await supabase
      .from('project_kick_votes')
      .delete()
      .eq('proposal_id',prop.id)
      .eq('voter_id',profileId);
    if(error&&!isMissingTableError(error))throw error;
  }
}

async function cancelAllProjectKickProposals(projectId){
  const active=await listActiveKickProposals(projectId).catch(()=>[]);
  for(const prop of active){
    await resolveKickProposalStatus(projectId,prop.id,'cancelled').catch(()=>{});
  }
}

async function enrichKickProposals(projectId,activeMemberIds,viewerId=null){
  const proposals=await listActiveKickProposals(projectId);
  if(!proposals.length)return [];
  const profileIds=[...new Set(proposals.flatMap(p=>[p.target_id,p.initiated_by]).filter(Boolean))];
  const profs=await publicProfiles(profileIds,viewerId);
  const byId=new Map(profs.map(p=>[p.id,p]));
  return proposals.map(p=>{
    const tally=evaluateKickTally(p.votesMap,activeMemberIds,p.target_id);
    const rawTarget=byId.get(p.target_id);
    return {
      id:p.id,
      projectId:p.project_id,
      targetId:p.target_id,
      targetProfile:rawTarget?redactProfileForViewer(rawTarget,viewerId):{id:p.target_id,username:'Member',avatar_url:null,rating:null,isNewcomer:true,ratingVisible:false,skills:[]},
      initiatedBy:p.initiated_by,
      initiatorName:byId.get(p.initiated_by)?.username||'Member',
      reason:p.reason||'',
      status:p.status,
      createdAt:p.created_at,
      votes:tally.votes,
      tally
    };
  });
}

async function finalizeProjectClosure(projectId,mode,reasonNote=''){
  const completedAt=new Date().toISOString();
  const {error}=await supabase
    .from('projects')
    .update({status:mode,completed_at:completedAt})
    .eq('id',projectId)
    .eq('status','active');
  if(error)throw error;
  await Promise.all([
    clearCloseVotes(projectId).catch(()=>{}),
    cancelAllProjectKickProposals(projectId).catch(()=>{}),
    supabase.from('join_requests').update({status:'not_selected'}).eq('project_id',projectId).eq('status','voting'),
    supabase.from('invites').update({status:'expired',responded_at:completedAt}).eq('project_id',projectId).eq('status','pending')
  ]);
  const msg=reasonNote||(
    mode==='completed'
      ? 'All active members voted to finish the project. Project closed — overlapping teammate ratings are now open.'
      : 'All active members voted to dissolve the group. Project closed — overlapping teammate ratings are now open.'
  );
  await postProjectSystemMessage(projectId,msg);
  const {data:allMembers}=await supabase.from('project_members').select('profile_id').eq('project_id',projectId);
  for(const m of allMembers||[]){
    await refreshRating(m.profile_id).catch(()=>{});
  }
  return {status:mode,completedAt};
}

async function buildProjectHistoryForUser(userId,onlyProjectIds=null){
  let mq=supabase
    .from('project_members')
    .select('project_id')
    .eq('profile_id',userId);
  if(Array.isArray(onlyProjectIds)){
    if(!onlyProjectIds.length)return [];
    mq=mq.in('project_id',onlyProjectIds);
  }
  const {data:myRows,error:mErr}=await mq;
  if(mErr)throw mErr;
  const projectIds=[...new Set((myRows||[]).map(r=>r.project_id).filter(Boolean))];
  if(!projectIds.length)return [];

  const [projRes,allMemberRows,ratingsRes]=await Promise.all([
    supabase
      .from('projects')
      .select('id,name,idea,status,created_by,created_at,completed_at')
      .in('id',projectIds)
      .order('created_at',{ascending:false}),
    loadProjectMemberRows(projectIds),
    supabase
      .from('project_ratings')
      .select('project_id,rated_id,score')
      .eq('rater_id',userId)
      .in('project_id',projectIds)
  ]);
  if(projRes.error)throw projRes.error;
  if(ratingsRes.error)throw ratingsRes.error;

  const uniqueProfileIds=[...new Set(allMemberRows.map(r=>r.profile_id).filter(Boolean))];
  const profiles=await publicProfiles(uniqueProfileIds,userId);
  const profileById=new Map(profiles.map(p=>[p.id,p]));

  const rowsByProject=new Map();
  for(const row of allMemberRows){
    const list=rowsByProject.get(row.project_id)||[];
    list.push(row);
    rowsByProject.set(row.project_id,list);
  }
  const ratingsByProject=new Map();
  for(const r of ratingsRes.data||[]){
    const map=ratingsByProject.get(r.project_id)||{};
    map[r.rated_id]=r.score;
    ratingsByProject.set(r.project_id,map);
  }

  return (projRes.data||[]).map(p=>{
    const mRows=rowsByProject.get(p.id)||[];
    const allMembers=mRows.map(r=>{
      const prof=profileById.get(r.profile_id)||{id:r.profile_id,username:'Member',skills:[],requirements:[],optionalRequirements:[],prohibitedRoles:[],rating:0,completedProjects:0};
      return {
        ...prof,
        joinedAt:r.joined_at,
        leftAt:r.left_at||null,
        leftReason:r.left_reason||null
      };
    });
    const activeMembers=allMembers.filter(m=>!m.leftAt);
    const mine=allMembers.find(m=>m.id===userId)||null;
    const classified=mine
      ? classifyRatingTargets(mine,allMembers,p.status,p.completed_at)
      : {ratable:[],nonOverlapping:[],stillActiveTogether:[]};
    const myRatings=ratingsByProject.get(p.id)||{};
    const pendingRatingCount=classified.ratable.filter(t=>!myRatings[t.id]).length;
    const endedAt=p.completed_at||mine?.leftAt||null;
    const rawTeamProfile=computeTeamProfile(activeMembers);
    const redactMember=m=>redactProfileForViewer(m,userId);
    return {
      ...p,
      members:activeMembers.map(redactMember),
      allMembers:allMembers.map(redactMember),
      teamProfile:redactTeamProfileForViewer(rawTeamProfile,activeMembers),
      myMembership:mine?{joinedAt:mine.joinedAt,leftAt:mine.leftAt,leftReason:mine.leftReason}:null,
      leftMemberIds:allMembers.filter(m=>Boolean(m.leftAt)).map(m=>m.id),
      ratableMembers:classified.ratable.map(redactMember),
      nonOverlappingMembers:classified.nonOverlapping.map(redactMember),
      stillActiveTogether:classified.stillActiveTogether.map(redactMember),
      myRatings,
      pendingRatingCount,
      ratingsComplete:classified.ratable.length>0&&pendingRatingCount===0,
      endedAt
    };
  });
}

async function reconcileGovernanceAfterDeparture(projectId){
  const {data:remaining,error:re}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId)
    .is('left_at',null);
  if(re)throw re;
  const activeIds=(remaining||[]).map(r=>r.profile_id);
  if(!activeIds.length){
    const closed=await finalizeProjectClosure(projectId,'dissolved','All members left. Project dissolved.');
    return {closed:true,status:closed.status,completedAt:closed.completedAt};
  }
  // Cancel open kick proposals if team size dropped below 3 (3/5 impossible)
  const {possible}=kickVoteThreshold(activeIds.length);
  const openKicks=await listActiveKickProposals(projectId).catch(()=>[]);
  for(const prop of openKicks){
    if(!possible){
      await resolveKickProposalStatus(projectId,prop.id,'cancelled').catch(()=>{});
      const [tp]=await publicProfiles([prop.target_id],null);
      await postProjectSystemMessage(
        projectId,
        `Removal vote for ${tp?.username||'member'} cancelled because fewer than 3 active members remain.`
      );
    }else{
      const tally=evaluateKickTally(prop.votesMap,activeIds,prop.target_id);
      if(tally.outcome==='rejected'){
        await resolveKickProposalStatus(projectId,prop.id,'rejected').catch(()=>{});
      }
    }
  }
  // Re-evaluate unanimous finish vote with the updated active roster
  const closeVotesMap=await getCloseVotesMap(projectId).catch(()=>({}));
  const closeEval=evaluateCloseVotes(closeVotesMap,activeIds);
  if(closeEval.closedMode){
    const closed=await finalizeProjectClosure(
      projectId,
      closeEval.closedMode,
      closeEval.closedMode==='completed'
        ? 'All remaining active members had voted to finish. Project is now completed!'
        : 'All remaining active members had voted to dissolve. Project is now dissolved!'
    );
    return {closed:true,status:closed.status,completedAt:closed.completedAt};
  }
  return {closed:false,status:'active',activeIds};
}

function pushMemoryProjectMessage(projectId,entry){
  if(!memoryProjectMessages.has(projectId)){
    if(memoryProjectMessages.size>=MAX_MEMORY_PROJECTS){
      const oldestKey=memoryProjectMessages.keys().next().value;
      if(oldestKey)memoryProjectMessages.delete(oldestKey);
    }
    memoryProjectMessages.set(projectId,[]);
  }
  const bucket=memoryProjectMessages.get(projectId);
  bucket.push(entry);
  if(bucket.length>MAX_MEMORY_MESSAGES_PER_PROJECT){
    bucket.splice(0,bucket.length-MAX_MEMORY_MESSAGES_PER_PROJECT);
  }
  return entry;
}

async function postProjectSystemMessage(projectId,body){
  const text=String(body||'').trim().slice(0,500);
  if(!projectId||!text||!supabase)return;
  try{
    const {error}=await supabase
      .from('project_messages')
      .insert({project_id:projectId,sender_id:null,body:text,kind:'system'});
    if(error){
      if(isMissingTableError(error)){
        pushMemoryProjectMessage(projectId,{
          id:crypto.randomUUID(),
          project_id:projectId,
          sender_id:null,
          senderName:'ProjectCrew',
          body:text,
          kind:'system',
          created_at:new Date().toISOString()
        });
      }
    }
  }catch{}
}

async function formatProjectMessages(rows,requesterId=null){
  const list=Array.isArray(rows)?rows:[];
  const senderIds=[...new Set(list.map(r=>r.sender_id).filter(Boolean))];
  let nameById=new Map();
  let avatarById=new Map();
  if(senderIds.length){
    const profRows=await selectProfileRowsByIds(senderIds);
    nameById=new Map(profRows.map(p=>[p.id,p.username]));
    const withAvatars=await attachVisibleAvatars(
      profRows.map(p=>({id:p.id,avatar_url:null,avatar_visibility:normalizeAvatarVisibility(p.avatar_visibility),_rawAvatarPath:p.avatar_url||null})),
      requesterId
    );
    avatarById=new Map(withAvatars.map(p=>[p.id,p.avatar_url||null]));
  }
  return list.map(r=>({
    id:r.id,
    projectId:r.project_id,
    senderId:r.sender_id||null,
    senderName:r.kind==='system'?'ProjectCrew':(r.senderName||nameById.get(r.sender_id)||'Member'),
    senderAvatarUrl:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    avatar_url:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    body:r.body,
    kind:r.kind==='system'?'system':'message',
    createdAt:r.created_at
  }));
}

function pushMemoryInviteMessage(inviteId,entry){
  if(!memoryInviteMessages.has(inviteId)){
    trimMap(memoryInviteMessages,MAX_MEMORY_PROJECTS);
    memoryInviteMessages.set(inviteId,[]);
  }
  const bucket=memoryInviteMessages.get(inviteId);
  bucket.push(entry);
  if(bucket.length>MAX_MEMORY_MESSAGES_PER_PROJECT){
    bucket.splice(0,bucket.length-MAX_MEMORY_MESSAGES_PER_PROJECT);
  }
  return entry;
}

async function formatInviteMessages(rows,requesterId=null){
  const list=Array.isArray(rows)?rows:[];
  const senderIds=[...new Set(list.map(r=>r.sender_id).filter(Boolean))];
  let nameById=new Map();
  let avatarById=new Map();
  if(senderIds.length){
    const profRows=await selectProfileRowsByIds(senderIds);
    nameById=new Map(profRows.map(p=>[p.id,p.username]));
    const withAvatars=await attachVisibleAvatars(
      profRows.map(p=>({id:p.id,avatar_url:null,avatar_visibility:normalizeAvatarVisibility(p.avatar_visibility),_rawAvatarPath:p.avatar_url||null})),
      requesterId
    );
    avatarById=new Map(withAvatars.map(p=>[p.id,p.avatar_url||null]));
  }
  return list.map(r=>({
    id:r.id,
    inviteId:r.invite_id,
    senderId:r.sender_id||null,
    senderName:r.kind==='system'?'ProjectCrew':(r.senderName||nameById.get(r.sender_id)||'Member'),
    senderAvatarUrl:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    avatar_url:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    body:r.body,
    kind:r.kind==='system'?'system':'message',
    createdAt:r.created_at
  }));
}

async function loadUserChatKeys(profileIds){
  const ids=[...new Set((profileIds||[]).filter(Boolean))];
  const map=new Map();
  if(!ids.length)return map;
  const {data,error}=await supabase
    .from('user_chat_keys')
    .select('profile_id,public_key,wrapped_private_key,updated_at')
    .in('profile_id',ids);
  if(error){
    if(isMissingTableError(error)){
      for(const id of ids){
        const entry=memoryUserChatKeys.get(id);
        if(entry)map.set(id,entry);
      }
      return map;
    }
    throw error;
  }
  for(const row of data||[]){
    map.set(row.profile_id,{
      publicKey:row.public_key,
      wrappedPrivateKey:row.wrapped_private_key,
      updatedAt:row.updated_at
    });
  }
  return map;
}

async function upsertUserChatKey(profileId,publicKey,wrappedPrivateKey){
  const now=new Date().toISOString();
  const {error}=await supabase
    .from('user_chat_keys')
    .upsert({
      profile_id:profileId,
      public_key:publicKey,
      wrapped_private_key:wrappedPrivateKey,
      updated_at:now
    },{onConflict:'profile_id'});
  if(error){
    if(isMissingTableError(error)){
      if(!memoryUserChatKeys.has(profileId))trimMap(memoryUserChatKeys,MAX_MEMORY_KEY_USERS);
      memoryUserChatKeys.set(profileId,{publicKey,wrappedPrivateKey,updatedAt:now});
      return {publicKey,wrappedPrivateKey,updatedAt:now,persisted:false};
    }
    throw error;
  }
  return {publicKey,wrappedPrivateKey,updatedAt:now,persisted:true};
}

async function loadRoomKeys(roomType,roomId){
  const bucketKey=`${roomType}:${roomId}`;
  const memRows=memoryRoomKeys.get(bucketKey)||[];
  const {data,error}=await supabase
    .from('chat_room_keys')
    .select('room_type,room_id,recipient_id,key_version,sender_id,sender_public_key,iv,wrapped_key,created_at')
    .eq('room_type',roomType)
    .eq('room_id',roomId)
    .order('key_version',{ascending:true});
  if(error){
    if(isMissingTableError(error)||isCheckViolationError(error)){
      return {rows:memRows,persisted:false};
    }
    throw error;
  }
  const dbRows=data||[];
  if(!memRows.length)return {rows:dbRows,persisted:true};
  const merged=new Map(dbRows.map(r=>[`${r.recipient_id}:${r.key_version}`,r]));
  for(const r of memRows){
    const k=`${r.recipient_id}:${r.key_version}`;
    if(!merged.has(k))merged.set(k,r);
  }
  return {rows:[...merged.values()],persisted:dbRows.length>0};
}

async function saveRoomKeys(roomType,roomId,entries){
  if(!entries.length)return {persisted:true};
  const payload=entries.map(e=>({
    room_type:roomType,
    room_id:roomId,
    recipient_id:e.recipientId,
    key_version:e.keyVersion,
    sender_id:e.senderId,
    sender_public_key:e.senderPublicKey,
    iv:e.iv,
    wrapped_key:e.wrappedKey
  }));
  const {error}=await supabase
    .from('chat_room_keys')
    .upsert(payload,{onConflict:'room_type,room_id,recipient_id,key_version'});
  if(error){
    if(isMissingTableError(error)||isCheckViolationError(error)){
      const bucketKey=`${roomType}:${roomId}`;
      const existing=memoryRoomKeys.get(bucketKey)||[];
      const map=new Map(existing.map(r=>[`${r.recipient_id}:${r.key_version}`,r]));
      const now=new Date().toISOString();
      for(const row of payload){
        map.set(`${row.recipient_id}:${row.key_version}`,{...row,created_at:now});
      }
      if(!memoryRoomKeys.has(bucketKey))trimMap(memoryRoomKeys,MAX_MEMORY_PROJECTS*2);
      memoryRoomKeys.set(bucketKey,[...map.values()]);
      return {persisted:false};
    }
    throw error;
  }
  return {persisted:true};
}

async function bumpProjectChatKeyEpoch(projectId){
  if(!projectId)return;
  const bucketKey=`project:${projectId}`;
  const {rows}=await loadRoomKeys('project',projectId).catch(()=>({rows:[]}));
  const highestExisting=rows.reduce((max,r)=>Math.max(max,Number(r.key_version||1)),0);
  const prevMin=memoryRoomMinKeyVersion.get(bucketKey)||1;
  const nextMin=Math.max(highestExisting,prevMin)+1;
  if(!memoryRoomMinKeyVersion.has(bucketKey))trimMap(memoryRoomMinKeyVersion,MAX_MEMORY_PROJECTS*2);
  memoryRoomMinKeyVersion.set(bucketKey,nextMin);
}

// --- User blocking helpers (Supabase primary + memory fallback) ---
async function loadBlockRelations(userId){
  const iBlocked=new Set();
  const blockedMe=new Set();
  const iBlockedRows=[];
  if(!userId)return {iBlocked,blockedMe,eitherBlocked:new Set(),iBlockedRows};

  const [outRes,inRes]=await Promise.all([
    supabase.from('user_blocks').select('blocked_id,created_at').eq('blocker_id',userId),
    supabase.from('user_blocks').select('blocker_id').eq('blocked_id',userId)
  ]);

  if(outRes.error||inRes.error){
    const err=outRes.error||inRes.error;
    if(!isMissingTableError(err))throw err;
    const outMap=memoryUserBlocks.get(userId);
    if(outMap){
      for(const [bid,createdAt] of outMap.entries()){
        iBlocked.add(bid);
        iBlockedRows.push({blockedId:bid,createdAt});
      }
    }
    for(const [blockerId,map] of memoryUserBlocks.entries()){
      if(map.has(userId))blockedMe.add(blockerId);
    }
    return {
      iBlocked,
      blockedMe,
      eitherBlocked:new Set([...iBlocked,...blockedMe]),
      iBlockedRows
    };
  }

  for(const row of outRes.data||[]){
    iBlocked.add(row.blocked_id);
    iBlockedRows.push({blockedId:row.blocked_id,createdAt:row.created_at});
  }
  for(const row of inRes.data||[]){
    blockedMe.add(row.blocker_id);
  }
  // Merge any session fallback blocks if present
  const outMap=memoryUserBlocks.get(userId);
  if(outMap){
    for(const [bid,createdAt] of outMap.entries()){
      if(!iBlocked.has(bid)){
        iBlocked.add(bid);
        iBlockedRows.push({blockedId:bid,createdAt});
      }
    }
  }
  for(const [blockerId,map] of memoryUserBlocks.entries()){
    if(map.has(userId))blockedMe.add(blockerId);
  }
  return {
    iBlocked,
    blockedMe,
    eitherBlocked:new Set([...iBlocked,...blockedMe]),
    iBlockedRows
  };
}

async function isBlockedBetween(userA,userB){
  if(!userA||!userB||userA===userB)return false;
  const rel=await loadBlockRelations(userA);
  return rel.eitherBlocked.has(userB);
}

async function addUserBlock(blockerId,blockedId){
  const now=new Date().toISOString();
  if(!memoryUserBlocks.has(blockerId)){
    trimMap(memoryUserBlocks,MAX_MEMORY_KEY_USERS);
    memoryUserBlocks.set(blockerId,new Map());
  }
  memoryUserBlocks.get(blockerId).set(blockedId,now);
  const {error}=await supabase
    .from('user_blocks')
    .upsert({blocker_id:blockerId,blocked_id:blockedId,created_at:now},{onConflict:'blocker_id,blocked_id'});
  if(error&&!isMissingTableError(error))throw error;
  // Automatically close open pending / chat_only direct invites between these two users
  await Promise.all([
    supabase
      .from('invites')
      .update({status:'passed',responded_at:now})
      .eq('sender_id',blockerId)
      .eq('recipient_id',blockedId)
      .in('status',['pending','chat_only']),
    supabase
      .from('invites')
      .update({status:'passed',responded_at:now})
      .eq('sender_id',blockedId)
      .eq('recipient_id',blockerId)
      .in('status',['pending','chat_only'])
  ]).catch(()=>{});
}

async function removeUserBlock(blockerId,blockedId){
  const bucket=memoryUserBlocks.get(blockerId);
  if(bucket)bucket.delete(blockedId);
  const {error}=await supabase
    .from('user_blocks')
    .delete()
    .eq('blocker_id',blockerId)
    .eq('blocked_id',blockedId);
  if(error&&!isMissingTableError(error))throw error;
}

// --- Past teammates & direct conversation helpers ---
async function getWorkedTogetherMap(userId){
  const result=new Map();
  if(!userId)return result;
  const {data:myRows,error:me}=await supabase
    .from('project_members')
    .select('project_id')
    .eq('profile_id',userId);
  if(me)throw me;
  const projectIds=[...new Set((myRows||[]).map(r=>r.project_id).filter(Boolean))];
  if(!projectIds.length)return result;

  const [{data:projs,error:pe},allMemberRows]=await Promise.all([
    supabase.from('projects').select('id,name,status,created_at,completed_at').in('id',projectIds),
    loadProjectMemberRows(projectIds)
  ]);
  if(pe)throw pe;

  const projById=new Map((projs||[]).map(p=>[p.id,p]));
  const rowsByProject=new Map();
  for(const r of allMemberRows){
    const list=rowsByProject.get(r.project_id)||[];
    list.push(r);
    rowsByProject.set(r.project_id,list);
  }

  for(const pid of projectIds){
    const proj=projById.get(pid);
    if(!proj)continue;
    const rows=rowsByProject.get(pid)||[];
    const myRow=rows.find(r=>r.profile_id===userId);
    if(!myRow||myRow.left_reason==='kicked')continue;
    for(const r of rows){
      if(r.profile_id===userId||r.left_reason==='kicked')continue;
      const entry=result.get(r.profile_id)||{partnerId:r.profile_id,sharedProjects:[]};
      if(!entry.sharedProjects.some(sp=>sp.id===proj.id)){
        entry.sharedProjects.push({
          id:proj.id,
          name:proj.name,
          status:proj.status,
          createdAt:proj.created_at,
          completedAt:proj.completed_at||null
        });
      }
      result.set(r.profile_id,entry);
    }
  }
  return result;
}

function normalizePairIds(userA,userB){
  return String(userA)<String(userB)?[userA,userB]:[userB,userA];
}

async function listDirectConversationsForUser(userId){
  const {data,error}=await supabase
    .from('direct_conversations')
    .select('id,user_a,user_b,created_at')
    .or(`user_a.eq.${userId},user_b.eq.${userId}`)
    .order('created_at',{ascending:false});
  if(error){
    if(isMissingTableError(error)){
      return [...memoryDirectConversations.values()].filter(c=>c.user_a===userId||c.user_b===userId);
    }
    throw error;
  }
  return data||[];
}

async function getOrCreateDirectConversation(userA,userB){
  const [ua,ub]=normalizePairIds(userA,userB);
  const {data:existing,error:fe}=await supabase
    .from('direct_conversations')
    .select('id,user_a,user_b,created_at')
    .eq('user_a',ua)
    .eq('user_b',ub)
    .maybeSingle();
  if(fe){
    if(isMissingTableError(fe)){
      const pairKey=`${ua}:${ub}`;
      for(const conv of memoryDirectConversations.values()){
        if(`${conv.user_a}:${conv.user_b}`===pairKey)return {conversation:conv,persisted:false};
      }
      const created={id:crypto.randomUUID(),user_a:ua,user_b:ub,created_at:new Date().toISOString()};
      trimMap(memoryDirectConversations,MAX_MEMORY_PROJECTS*2);
      memoryDirectConversations.set(created.id,created);
      return {conversation:created,persisted:false};
    }
    throw fe;
  }
  if(existing)return {conversation:existing,persisted:true};
  const {data:inserted,error:ie}=await supabase
    .from('direct_conversations')
    .insert({user_a:ua,user_b:ub})
    .select('id,user_a,user_b,created_at')
    .single();
  if(ie){
    if(isMissingTableError(ie)){
      const pairKey=`${ua}:${ub}`;
      for(const conv of memoryDirectConversations.values()){
        if(`${conv.user_a}:${conv.user_b}`===pairKey)return {conversation:conv,persisted:false};
      }
      const created={id:crypto.randomUUID(),user_a:ua,user_b:ub,created_at:new Date().toISOString()};
      trimMap(memoryDirectConversations,MAX_MEMORY_PROJECTS*2);
      memoryDirectConversations.set(created.id,created);
      return {conversation:created,persisted:false};
    }
    throw ie;
  }
  return {conversation:inserted,persisted:true};
}

async function loadDirectConversationForUser(convId,userId){
  const {data,error}=await supabase
    .from('direct_conversations')
    .select('id,user_a,user_b,created_at')
    .eq('id',convId)
    .maybeSingle();
  if(error){
    if(isMissingTableError(error)){
      const conv=memoryDirectConversations.get(convId)||null;
      if(!conv)return {error:404,message:'Conversation not found.'};
      if(conv.user_a!==userId&&conv.user_b!==userId)return {error:403,message:'Participants only.'};
      const partnerId=conv.user_a===userId?conv.user_b:conv.user_a;
      if(await isBlockedBetween(userId,partnerId)){
        return {error:403,message:'Messaging is unavailable because one of you has blocked the other.'};
      }
      return {conversation:conv,partnerId,persisted:false};
    }
    throw error;
  }
  if(!data)return {error:404,message:'Conversation not found.'};
  if(data.user_a!==userId&&data.user_b!==userId){
    return {error:403,message:'Only conversation participants can access this.'};
  }
  const partnerId=data.user_a===userId?data.user_b:data.user_a;
  if(await isBlockedBetween(userId,partnerId)){
    return {error:403,message:'Messaging is unavailable because one of you has blocked the other.'};
  }
  return {conversation:data,partnerId,persisted:true};
}

function pushMemoryDirectMessage(conversationId,entry){
  if(!memoryDirectMessages.has(conversationId)){
    trimMap(memoryDirectMessages,MAX_MEMORY_PROJECTS*2);
    memoryDirectMessages.set(conversationId,[]);
  }
  const bucket=memoryDirectMessages.get(conversationId);
  bucket.push(entry);
  if(bucket.length>MAX_MEMORY_MESSAGES_PER_PROJECT){
    bucket.splice(0,bucket.length-MAX_MEMORY_MESSAGES_PER_PROJECT);
  }
  return entry;
}

async function formatDirectMessages(rows,requesterId=null){
  const list=Array.isArray(rows)?rows:[];
  const senderIds=[...new Set(list.map(r=>r.sender_id).filter(Boolean))];
  let nameById=new Map();
  let avatarById=new Map();
  if(senderIds.length){
    const profRows=await selectProfileRowsByIds(senderIds);
    nameById=new Map(profRows.map(p=>[p.id,p.username]));
    const withAvatars=await attachVisibleAvatars(
      profRows.map(p=>({id:p.id,avatar_url:null,avatar_visibility:normalizeAvatarVisibility(p.avatar_visibility),_rawAvatarPath:p.avatar_url||null})),
      requesterId
    );
    avatarById=new Map(withAvatars.map(p=>[p.id,p.avatar_url||null]));
  }
  return list.map(r=>({
    id:r.id,
    conversationId:r.conversation_id,
    senderId:r.sender_id||null,
    senderName:r.kind==='system'?'ProjectCrew':(r.senderName||nameById.get(r.sender_id)||'Member'),
    senderAvatarUrl:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    avatar_url:r.kind==='system'?null:(r.sender_id?(avatarById.get(r.sender_id)||null):null),
    body:r.body,
    kind:r.kind==='system'?'system':'message',
    createdAt:r.created_at
  }));
}

async function requireProjectChatMember(projectId,userId){
  const {data:proj,error:pe}=await supabase
    .from('projects')
    .select('id,name,status')
    .eq('id',projectId)
    .maybeSingle();
  if(pe)throw pe;
  if(!proj)return {error:404,message:'Project not found.'};

  const rows=await loadProjectMemberRows([projectId]);
  const myRow=rows.find(r=>r.profile_id===userId);
  if(!myRow)return {error:403,message:'Only project members can access this chat.'};
  if(myRow.left_reason==='kicked'){
    return {error:403,message:'Removed members cannot access this project chat.'};
  }
  if(proj.status==='active'){
    if(myRow.left_at)return {error:403,message:'Only current active members can access active project chat.'};
    const activeParticipantIds=rows.filter(r=>!r.left_at).map(r=>r.profile_id).filter(Boolean);
    return {project:proj,activeParticipantIds};
  }
  // Completed or dissolved project: all non-kicked members who worked on the project can continue chatting
  const activeParticipantIds=rows
    .filter(r=>r.left_reason!=='kicked')
    .map(r=>r.profile_id)
    .filter(Boolean);
  return {project:proj,activeParticipantIds};
}

async function getChatRoomAccess(roomType,roomId,userId){
  if(roomType==='project'){
    return requireProjectChatMember(roomId,userId);
  }
  if(roomType==='direct'){
    const access=await loadDirectConversationForUser(roomId,userId);
    if(access.error)return access;
    return {
      activeParticipantIds:[access.conversation.user_a,access.conversation.user_b],
      conversation:access.conversation
    };
  }
  const {data:invite,error:ie}=await supabase
    .from('invites')
    .select('id,sender_id,recipient_id,status,project_id')
    .eq('id',roomId)
    .maybeSingle();
  if(ie)throw ie;
  if(!invite)return {error:404,message:'Invitation conversation not found.'};
  if(invite.sender_id!==userId&&invite.recipient_id!==userId){
    return {error:403,message:'Only invitation participants can access this conversation.'};
  }
  const partnerId=invite.sender_id===userId?invite.recipient_id:invite.sender_id;
  if(await isBlockedBetween(userId,partnerId)){
    return {error:403,message:'Messaging is unavailable because one of you has blocked the other.'};
  }
  return {activeParticipantIds:[invite.sender_id,invite.recipient_id],invite};
}

async function requireActiveProjectMember(projectId,userId,{requireActiveProject=false}={}){
  const {data:proj,error:pe}=await supabase
    .from('projects')
    .select('id,name,status')
    .eq('id',projectId)
    .maybeSingle();
  if(pe)throw pe;
  if(!proj)return {error:404,message:'Project not found.'};
  if(requireActiveProject&&proj.status!=='active'){
    return {error:409,message:'This project is no longer active.'};
  }
  const {data:membership,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId)
    .eq('profile_id',userId)
    .is('left_at',null)
    .maybeSingle();
  if(me)throw me;
  if(!membership)return {error:403,message:'Only current project members can access this.'};
  return {project:proj};
}

async function upsertJoinRequestRow({projectId,candidateId,origin='applicant',proposedBy=null}){
  let res=await supabase
    .from('join_requests')
    .upsert(
      {project_id:projectId,candidate_id:candidateId,status:'voting',origin,proposed_by:proposedBy||null},
      {onConflict:'project_id,candidate_id'}
    )
    .select('id,project_id,candidate_id,status,origin,proposed_by,created_at')
    .single();
  if(res.error&&isMissingColumnError(res.error)){
    res=await supabase
      .from('join_requests')
      .upsert({project_id:projectId,candidate_id:candidateId,status:'voting'},{onConflict:'project_id,candidate_id'})
      .select('id,project_id,candidate_id,status,created_at')
      .single();
  }
  if(res.error)throw res.error;
  recordJoinRequestMeta(res.data.id,projectId,candidateId,origin,proposedBy);
  return {
    ...res.data,
    origin:resolveJoinRequestOrigin(res.data,projectId),
    proposed_by:resolveJoinRequestProposer(res.data,projectId)
  };
}

async function createApprovedProposalInvite({projectId,candidateId,proposerId,memberIds,yes,total,requesterId}){
  const {data:proj}=await supabase
    .from('projects')
    .select('id,name,idea,status')
    .eq('id',projectId)
    .maybeSingle();
  const senderId=(proposerId&&memberIds.includes(proposerId)&&proposerId!==candidateId)
    ? proposerId
    : (memberIds.find(id=>id!==candidateId)||proposerId||requesterId);

  const {data:existingInv}=await supabase
    .from('invites')
    .select('*')
    .eq('project_id',projectId)
    .eq('recipient_id',candidateId)
    .in('status',['pending','chat_only'])
    .order('created_at',{ascending:false})
    .limit(1)
    .maybeSingle();

  let invRow=existingInv||null;
  if(!invRow){
    const projName=proj?.name||'our project';
    const projIdea=String(proj?.idea||'').trim();
    const ideaText=`Team proposal approved (${yes}/${total} yes) to invite you to "${projName}"${projIdea?`: ${projIdea}`:''}`.slice(0,500);
    const {data:inserted,error:insErr}=await supabase
      .from('invites')
      .insert({
        sender_id:senderId,
        recipient_id:candidateId,
        project_id:projectId,
        idea:ideaText.length>=10?ideaText:`Team invite to join ${projName}`.slice(0,500),
        source:'team',
        status:'pending'
      })
      .select()
      .single();
    if(insErr)throw insErr;
    invRow=inserted;
  }
  if(invRow?.id){
    memoryApprovedProposalInvites.add(invRow.id);
    const [enriched]=await enrichInviteRows([invRow],requesterId);
    return enriched?{...enriched,approvedProposal:true}:{...invRow,approvedProposal:true};
  }
  return null;
}

async function evaluateJoinRequestVote(projectId,requestId,requesterId=null){
  const {data:members,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId)
    .is('left_at',null);
  if(me)throw me;
  const memberIds=(members||[]).map(m=>m.profile_id);
  const memberSet=new Set(memberIds);
  const total=memberIds.length;
  const needed=Math.floor(total/2)+1;

  let reqRes=await supabase
    .from('join_requests')
    .select('id,project_id,candidate_id,status,origin,proposed_by,votes:join_votes(voter_id,approve)')
    .eq('id',requestId)
    .eq('project_id',projectId)
    .maybeSingle();
  if(reqRes.error&&isMissingColumnError(reqRes.error)){
    reqRes=await supabase
      .from('join_requests')
      .select('id,project_id,candidate_id,status,votes:join_votes(voter_id,approve)')
      .eq('id',requestId)
      .eq('project_id',projectId)
      .maybeSingle();
  }
  if(reqRes.error)throw reqRes.error;
  const request=reqRes.data;
  if(!request||request.status!=='voting'){
    return {outcome:'closed',tally:{yes:0,no:0,voted:0,total,needed},votes:{}};
  }

  const origin=resolveJoinRequestOrigin(request,projectId);
  const proposedBy=resolveJoinRequestProposer(request,projectId);
  const activeVotes=(request.votes||[]).filter(v=>memberSet.has(v.voter_id));
  const yes=activeVotes.filter(v=>v.approve).length;
  const no=activeVotes.filter(v=>!v.approve).length;
  const voted=activeVotes.length;
  const votesMap=Object.fromEntries(activeVotes.map(v=>[v.voter_id,v.approve]));
  const tally={yes,no,voted,total,needed};

  const [candidateProfile]=await publicProfiles([request.candidate_id],requesterId);
  const candidateName=candidateProfile?.username||'Candidate';

  if(total>0&&yes>=needed){
    // Verify candidate did not join another active project or pick up a block while waiting
    const [busy,candBlocks]=await Promise.all([
      currentProject(request.candidate_id),
      loadBlockRelations(request.candidate_id)
    ]);
    if(busy&&busy.id!==projectId){
      await supabase.from('join_requests').update({status:'not_selected'}).eq('id',request.id);
      await postProjectSystemMessage(projectId,`${candidateName} joined another project before the vote completed.`);
      return {outcome:'unavailable',origin,candidate:candidateProfile||null,tally,votes:votesMap};
    }
    if(memberIds.some(mid=>candBlocks.eitherBlocked.has(mid))){
      await supabase.from('join_requests').update({status:'not_selected'}).eq('id',request.id);
      await postProjectSystemMessage(projectId,`Vote for ${candidateName} could not complete because of a user block.`);
      return {outcome:'unavailable',origin,candidate:candidateProfile||null,tally,votes:votesMap};
    }

    // Team proposals send an invite once the majority vote passes; only direct applicants join immediately
    if(origin==='proposal'){
      await supabase.from('join_requests').update({status:'selected'}).eq('id',request.id);
      const invite=await createApprovedProposalInvite({
        projectId,
        candidateId:request.candidate_id,
        proposerId:proposedBy||requesterId,
        memberIds,
        yes,
        total,
        requesterId
      });
      await postProjectSystemMessage(
        projectId,
        `Majority approved inviting ${candidateName} (${yes}/${total} yes) — a team invitation has been sent.`
      );
      return {
        outcome:'invited',
        origin:'proposal',
        invite,
        candidate:candidateProfile||{id:request.candidate_id,username:candidateName},
        tally,
        votes:votesMap
      };
    }

    await supabase.from('join_requests').update({status:'selected'}).eq('id',request.id);
    const rejoinedAt=new Date().toISOString();
    let upRes=await supabase
      .from('project_members')
      .upsert({project_id:projectId,profile_id:request.candidate_id,joined_at:rejoinedAt,left_at:null,left_reason:null},{onConflict:'project_id,profile_id'});
    if(upRes.error&&isMissingColumnError(upRes.error)){
      upRes=await supabase
        .from('project_members')
        .upsert({project_id:projectId,profile_id:request.candidate_id,joined_at:rejoinedAt,left_at:null},{onConflict:'project_id,profile_id'});
    }
    if(upRes.error)throw upRes.error;
    memoryLeftReasons.delete(`${projectId}:${request.candidate_id}`);
    // Clear any other pending join requests from this candidate across other teams
    await supabase
      .from('join_requests')
      .update({status:'not_selected'})
      .eq('candidate_id',request.candidate_id)
      .eq('status','voting')
      .neq('id',request.id);
    const updatedTeam=await syncTeamSnapshot(projectId,requesterId).catch(()=>null);
    await postProjectSystemMessage(
      projectId,
      `${candidateName} joined the team by majority vote (${yes}/${total} yes). Team roles updated.`
    );
    return {
      outcome:'approved',
      origin:'applicant',
      selected:candidateProfile||{id:request.candidate_id,username:candidateName},
      team:updatedTeam,
      tally,
      votes:votesMap
    };
  }

  if(total>0&&voted>=total&&yes<needed){
    await supabase.from('join_requests').update({status:'not_selected'}).eq('id',request.id);
    await postProjectSystemMessage(
      projectId,
      `Vote closed for ${candidateName} (${yes}/${total} yes — majority not reached).`
    );
    return {
      outcome:'rejected',
      origin,
      candidate:candidateProfile||{id:request.candidate_id,username:candidateName},
      tally,
      votes:votesMap
    };
  }

  return {
    outcome:'pending',
    origin,
    candidate:candidateProfile||{id:request.candidate_id,username:candidateName},
    tally,
    votes:votesMap
  };
}

const usernameSchema=z.string().trim().min(3).max(24).regex(/^[\p{L}\p{N}_.-]+$/u);
const emailSchema=z.string().trim().toLowerCase().email().max(254);
const passwordSchema=z.string().min(10).max(128);
const safeRoleText=z.string().trim().min(2).max(60).refine(v=>!v.includes('::'),'Invalid role name.');
const skillItemSchema=z.object({
  role:safeRoleText,
  selfRating:z.coerce.number().int().min(1).max(5).default(3)
});
const requirementItemSchema=z.object({
  role:safeRoleText,
  minRating:z.coerce.number().int().min(1).max(5).default(1)
});
const prohibitedRoleSchema=safeRoleText;
const profileSchema=z.object({
  about:z.string().max(500).default(''),
  skills:z.array(skillItemSchema).max(30),
  requirements:z.array(requirementItemSchema).max(30).default([]),
  optionalRequirements:z.array(requirementItemSchema).max(30).default([]),
  prohibitedRoles:z.array(prohibitedRoleSchema).max(30).default([])
});

function dedupeRoles(items){
  const seen=new Map();
  for(const item of items){
    seen.set(item.role.toLowerCase(),item);
  }
  return [...seen.values()];
}

// Enforce mutual exclusion across prohibited, required, and optional roles
function normalizeLookingFor(requirements=[],optionalRequirements=[],prohibitedRoles=[]){
  const prohibitedMap=new Map();
  for(const raw of prohibitedRoles){
    const role=String(raw||'').trim();
    if(role)prohibitedMap.set(role.toLowerCase(),role);
  }
  const requiredMap=new Map();
  for(const item of requirements){
    const key=item.role.toLowerCase();
    if(!prohibitedMap.has(key)){
      requiredMap.set(key,{role:item.role,minRating:clampStars(item.minRating,1)});
    }
  }
  const optionalMap=new Map();
  for(const item of optionalRequirements){
    const key=item.role.toLowerCase();
    if(!prohibitedMap.has(key)&&!requiredMap.has(key)){
      optionalMap.set(key,{role:item.role,minRating:clampStars(item.minRating,1)});
    }
  }
  return {
    requirements:[...requiredMap.values()],
    optionalRequirements:[...optionalMap.values()],
    prohibitedRoles:[...prohibitedMap.values()]
  };
}

function decodePrefixedRole(rawRole,rawRating){
  const text=String(rawRole||'');
  if(text.startsWith('prohibited::')){
    return {role:text.slice('prohibited::'.length),kind:'prohibited',minRating:null};
  }
  if(text.startsWith('optional::')){
    return {role:text.slice('optional::'.length),kind:'optional',minRating:clampStars(rawRating,1)};
  }
  return {role:text,kind:'required',minRating:clampStars(rawRating,1)};
}

function parseLegacyKind(specs){
  if(!Array.isArray(specs))return 'required';
  const marker=specs.find(item=>typeof item==='string'&&/^kind:(required|optional|prohibited)$/.test(item));
  return marker?marker.split(':')[1]:'required';
}

// Automatically supports (1) new schema with kind/min_rating, (2) min_rating-only schema, and (3) legacy specializations text[]
async function fetchSkillsForIds(ids){
  if(!ids.length)return [];
  const res=await supabase.from('skills').select('profile_id,role,self_rating').in('profile_id',ids);
  if(!res.error){
    return (res.data||[]).map(row=>({
      profile_id:row.profile_id,
      role:row.role,
      selfRating:clampStars(row.self_rating,3)
    }));
  }
  if(!isMissingColumnError(res.error))throw res.error;
  const fallback=await supabase.from('skills').select('profile_id,role,specializations').in('profile_id',ids);
  if(fallback.error)throw fallback.error;
  return (fallback.data||[]).map(row=>({
    profile_id:row.profile_id,
    role:row.role,
    selfRating:parseLegacyRating(row.specializations,3)
  }));
}

async function fetchRequirementsForIds(ids){
  if(!ids.length)return [];
  const res=await supabase.from('requirements').select('profile_id,role,kind,min_rating').in('profile_id',ids);
  if(!res.error){
    return (res.data||[]).map(row=>{
      const kind=['required','optional','prohibited'].includes(row.kind)?row.kind:'required';
      return {
        profile_id:row.profile_id,
        role:row.role,
        kind,
        minRating:kind==='prohibited'?null:clampStars(row.min_rating,1)
      };
    });
  }
  if(!isMissingColumnError(res.error))throw res.error;

  const mid=await supabase.from('requirements').select('profile_id,role,min_rating').in('profile_id',ids);
  if(!mid.error){
    return (mid.data||[]).map(row=>{
      const decoded=decodePrefixedRole(row.role,row.min_rating);
      return {profile_id:row.profile_id,...decoded};
    });
  }
  if(!isMissingColumnError(mid.error))throw mid.error;

  const legacy=await supabase.from('requirements').select('profile_id,role,specializations').in('profile_id',ids);
  if(legacy.error)throw legacy.error;
  return (legacy.data||[]).map(row=>{
    const kind=parseLegacyKind(row.specializations);
    return {
      profile_id:row.profile_id,
      role:row.role,
      kind,
      minRating:kind==='prohibited'?null:parseLegacyRating(row.specializations,1)
    };
  });
}

function splitRequirements(rows){
  const requirements=[];
  const optionalRequirements=[];
  const prohibitedRoles=[];
  for(const row of rows||[]){
    if(row.kind==='prohibited')prohibitedRoles.push(row.role);
    else if(row.kind==='optional')optionalRequirements.push({role:row.role,minRating:clampStars(row.minRating,1)});
    else requirements.push({role:row.role,minRating:clampStars(row.minRating,1)});
  }
  return {requirements,optionalRequirements,prohibitedRoles};
}

async function replaceSkills(profileId,skills){
  const {error:delErr}=await supabase.from('skills').delete().eq('profile_id',profileId);
  if(delErr)throw delErr;
  if(!skills.length)return;
  const {error:insErr}=await supabase.from('skills').insert(
    skills.map(s=>({profile_id:profileId,role:s.role,self_rating:clampStars(s.selfRating,3)}))
  );
  if(!insErr)return;
  if(!isMissingColumnError(insErr))throw insErr;
  const {error:fbErr}=await supabase.from('skills').insert(
    skills.map(s=>({profile_id:profileId,role:s.role,specializations:[`rating:${clampStars(s.selfRating,3)}`]}))
  );
  if(fbErr)throw fbErr;
}

async function replaceRequirements(profileId,requirements,optionalRequirements=[],prohibitedRoles=[]){
  const {error:delErr}=await supabase.from('requirements').delete().eq('profile_id',profileId);
  if(delErr)throw delErr;
  const normalized=normalizeLookingFor(requirements,optionalRequirements,prohibitedRoles);
  const allRows=[
    ...normalized.requirements.map(r=>({profile_id:profileId,role:r.role,kind:'required',min_rating:clampStars(r.minRating,1)})),
    ...normalized.optionalRequirements.map(r=>({profile_id:profileId,role:r.role,kind:'optional',min_rating:clampStars(r.minRating,1)})),
    ...normalized.prohibitedRoles.map(role=>({profile_id:profileId,role,kind:'prohibited',min_rating:null}))
  ];
  if(!allRows.length)return;

  const {error:insErr}=await supabase.from('requirements').insert(allRows);
  if(!insErr)return;
  if(!isMissingColumnError(insErr)){
    // If NOT NULL still exists on min_rating alongside kind column, retry prohibited rows with min_rating: 1
    if(insErr.code==='23502'){
      const retryRows=allRows.map(r=>r.kind==='prohibited'?{...r,min_rating:1}:r);
      const {error:retryErr}=await supabase.from('requirements').insert(retryRows);
      if(!retryErr)return;
      throw retryErr;
    }
    throw insErr;
  }

  const midRows=[
    ...normalized.requirements.map(r=>({profile_id:profileId,role:r.role,min_rating:clampStars(r.minRating,1)})),
    ...normalized.optionalRequirements.map(r=>({profile_id:profileId,role:`optional::${r.role}`,min_rating:clampStars(r.minRating,1)})),
    ...normalized.prohibitedRoles.map(role=>({profile_id:profileId,role:`prohibited::${role}`,min_rating:1}))
  ];
  const {error:midErr}=await supabase.from('requirements').insert(midRows);
  if(!midErr)return;
  if(!isMissingColumnError(midErr))throw midErr;

  const legacyRows=[
    ...normalized.requirements.map(r=>({profile_id:profileId,role:r.role,specializations:['kind:required',`rating:${clampStars(r.minRating,1)}`]})),
    ...normalized.optionalRequirements.map(r=>({profile_id:profileId,role:r.role,specializations:['kind:optional',`rating:${clampStars(r.minRating,1)}`]})),
    ...normalized.prohibitedRoles.map(role=>({profile_id:profileId,role,specializations:['kind:prohibited']}))
  ];
  const {error:fbErr}=await supabase.from('requirements').insert(legacyRows);
  if(fbErr)throw fbErr;
}

function computeSkillAverage(skills){
  if(!Array.isArray(skills)||!skills.length)return null;
  const total=skills.reduce((sum,s)=>sum+clampStars(s.selfRating,3),0);
  return Number((total/skills.length).toFixed(2));
}

async function fetchRatedProjectStats(ids){
  const map=new Map();
  if(!Array.isArray(ids)||!ids.length)return map;
  const unique=[...new Set(ids.filter(Boolean))];
  if(!unique.length)return map;
  const {data,error}=await supabase
    .from('project_ratings')
    .select('rated_id,project_id,score')
    .in('rated_id',unique);
  if(error){
    if(isMissingTableError(error))return map;
    throw error;
  }
  const byUser=new Map();
  for(const row of data||[]){
    const score=Number(row.score);
    if(!Number.isFinite(score)||score<1||score>5)continue;
    let projMap=byUser.get(row.rated_id);
    if(!projMap){projMap=new Map();byUser.set(row.rated_id,projMap);}
    const list=projMap.get(row.project_id)||[];
    list.push(score);
    projMap.set(row.project_id,list);
  }
  for(const [uid,projMap] of byUser.entries()){
    const projectAvgs=[...projMap.values()].map(scores=>scores.reduce((a,b)=>a+b,0)/scores.length);
    const peerAvg=projectAvgs.length
      ? Number((projectAvgs.reduce((a,b)=>a+b,0)/projectAvgs.length).toFixed(2))
      : null;
    map.set(uid,{ratedProjectsCount:projMap.size,peerAvg});
  }
  return map;
}

function redactTeamForViewer(team,viewerId=null){
  if(!team)return null;
  const rawMembers=Array.isArray(team.members)?team.members:[];
  const rawTp=team.teamProfile||computeTeamProfile(rawMembers);
  return {
    ...team,
    members:rawMembers.map(m=>redactProfileForViewer(m,viewerId)),
    teamProfile:redactTeamProfileForViewer(rawTp,rawMembers)
  };
}

function summarizeTeamFit(candidate,teamProfile){
  if(!candidate||!teamProfile)return null;
  const match=evaluateTeamMatch(candidate,teamProfile);
  const hasConflict=
    match.reason==='team_prohibits_user_role'||
    match.reason==='user_prohibits_team_required'||
    match.reason==='user_prohibits_team_offered';
  const matchedRoles=[
    ...(match.matchedTeamRequired||[]),
    ...(match.matchedTeamOptional||[])
  ].map(x=>x.role);
  return {
    eligible:Boolean(match.eligible),
    reason:match.reason,
    fillsRequired:Boolean(match.fillsRequired),
    matchedRoles,
    hasConflict,
    conflicts:Array.isArray(match.conflicts)?match.conflicts:[]
  };
}

const AVATAR_BUCKET='avatars';
const AVATAR_SIGNED_URL_TTL=3600;
const AVATAR_MAX_BYTES=2*1024*1024;
const AVATAR_VISIBILITIES=['public','team_only','selected_people'];
const avatarVisibilitySchema=z.enum(['public','team_only','selected_people']);

const avatarUpload=multer({
  storage:multer.memoryStorage(),
  limits:{fileSize:AVATAR_MAX_BYTES,files:1}
});

function handleAvatarUploadMiddleware(req,res,next){
  const ct=String(req.headers['content-type']||'').toLowerCase();
  if(!ct.includes('multipart/form-data'))return next();
  avatarUpload.fields([
    {name:'avatar',maxCount:1},
    {name:'file',maxCount:1},
    {name:'image',maxCount:1}
  ])(req,res,err=>{
    if(!err)return next();
    if(err instanceof multer.MulterError){
      if(err.code==='LIMIT_FILE_SIZE'){
        return fail(res,400,'Profile picture must be 2 MB or smaller.');
      }
      return fail(res,400,err.message||'Invalid image upload.');
    }
    return fail(res,400,err.message||'Invalid image upload.');
  });
}

function normalizeAvatarVisibility(value){
  return AVATAR_VISIBILITIES.includes(value)?value:'public';
}

function normalizeAvatarStoragePath(rawAvatarUrl){
  const raw=String(rawAvatarUrl||'').trim();
  if(!raw)return null;
  if(/^https?:\/\//i.test(raw))return raw;
  const cleaned=raw.replace(/^\/+/,'');
  return cleaned.startsWith('avatars/')?cleaned.slice('avatars/'.length):cleaned;
}

function detectImageMime(buffer){
  if(!Buffer.isBuffer(buffer)||buffer.length<12)return null;
  if(buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff)return 'image/jpeg';
  if(
    buffer[0]===0x89&&buffer[1]===0x50&&buffer[2]===0x4e&&buffer[3]===0x47&&
    buffer[4]===0x0d&&buffer[5]===0x0a&&buffer[6]===0x1a&&buffer[7]===0x0a
  ){
    return 'image/png';
  }
  if(
    buffer.subarray(0,4).toString('ascii')==='RIFF'&&
    buffer.subarray(8,12).toString('ascii')==='WEBP'
  ){
    return 'image/webp';
  }
  return null;
}

async function signAvatarPath(rawAvatarUrl){
  const key=normalizeAvatarStoragePath(rawAvatarUrl);
  if(!key)return null;
  if(/^https?:\/\//i.test(key))return key;
  if(!supabase)return null;
  try{
    const {data,error}=await supabase.storage
      .from(AVATAR_BUCKET)
      .createSignedUrl(key,AVATAR_SIGNED_URL_TTL);
    if(error||!data?.signedUrl)return null;
    return data.signedUrl;
  }catch{
    return null;
  }
}

async function getActiveTeammateIdSet(userId){
  const set=new Set();
  if(!userId||!supabase)return set;
  const {data:myTeams,error:myErr}=await supabase
    .from('project_members')
    .select('project_id,projects!inner(status)')
    .eq('profile_id',userId)
    .is('left_at',null)
    .eq('projects.status','active');
  if(myErr||!myTeams?.length)return set;
  const teamIds=[...new Set(myTeams.map(r=>r.project_id).filter(Boolean))];
  if(!teamIds.length)return set;
  const {data:mates,error:mateErr}=await supabase
    .from('project_members')
    .select('profile_id')
    .in('project_id',teamIds)
    .is('left_at',null);
  if(mateErr)return set;
  for(const m of mates||[]){
    if(m.profile_id)set.add(m.profile_id);
  }
  return set;
}

async function usersShareActiveTeam(userIdA,userIdB){
  if(!userIdA||!userIdB||!supabase)return false;
  if(userIdA===userIdB)return true;
  const mates=await getActiveTeammateIdSet(userIdB);
  return mates.has(userIdA);
}

async function isAvatarViewerAllowed(ownerUserId,viewerUserId){
  if(!ownerUserId||!viewerUserId||!supabase)return false;
  const {data,error}=await supabase
    .from('avatar_allowed_viewers')
    .select('viewer_user_id')
    .eq('owner_user_id',ownerUserId)
    .eq('viewer_user_id',viewerUserId)
    .maybeSingle();
  if(error)return false;
  return Boolean(data);
}

async function getVisibleAvatar(targetUser,requesterId){
  if(!targetUser?.id)return null;
  const rawPath=targetUser._rawAvatarPath!==undefined?targetUser._rawAvatarPath:targetUser.avatar_url;
  if(!rawPath)return null;
  const visibility=normalizeAvatarVisibility(targetUser.avatar_visibility);

  let permitted=false;
  if(requesterId&&requesterId===targetUser.id){
    permitted=true;
  }else if(visibility==='public'){
    permitted=true;
  }else if(visibility==='team_only'&&requesterId){
    permitted=await usersShareActiveTeam(targetUser.id,requesterId);
  }else if(visibility==='selected_people'&&requesterId){
    permitted=await isAvatarViewerAllowed(targetUser.id,requesterId);
  }

  if(!permitted)return null;
  return signAvatarPath(rawPath);
}

async function attachVisibleAvatars(profiles,requesterId=null){
  const list=Array.isArray(profiles)?profiles:[];
  if(!list.length)return [];

  const needsTeamCheck=Boolean(requesterId&&list.some(p=>p.id!==requesterId&&p._rawAvatarPath&&normalizeAvatarVisibility(p.avatar_visibility)==='team_only'));
  const selectedOwners=requesterId
    ? [...new Set(list.filter(p=>p.id!==requesterId&&p._rawAvatarPath&&normalizeAvatarVisibility(p.avatar_visibility)==='selected_people').map(p=>p.id))]
    : [];

  const [teammateSet,allowedRowsRes]=await Promise.all([
    needsTeamCheck?getActiveTeammateIdSet(requesterId):Promise.resolve(new Set()),
    selectedOwners.length
      ? supabase
          .from('avatar_allowed_viewers')
          .select('owner_user_id')
          .eq('viewer_user_id',requesterId)
          .in('owner_user_id',selectedOwners)
      : Promise.resolve({data:[],error:null})
  ]);

  const allowedOwnerSet=new Set(
    allowedRowsRes?.error?[]:(allowedRowsRes?.data||[]).map(r=>r.owner_user_id)
  );

  const authorizedKeys=new Map();
  for(const p of list){
    const rawPath=p._rawAvatarPath;
    if(!rawPath)continue;
    const visibility=normalizeAvatarVisibility(p.avatar_visibility);
    const permitted=
      (requesterId&&requesterId===p.id)||
      visibility==='public'||
      (visibility==='team_only'&&requesterId&&teammateSet.has(p.id))||
      (visibility==='selected_people'&&requesterId&&allowedOwnerSet.has(p.id));
    if(permitted){
      const key=normalizeAvatarStoragePath(rawPath);
      if(key)authorizedKeys.set(p.id,key);
    }
  }

  const signedByPath=new Map();
  const storageKeys=[...new Set([...authorizedKeys.values()].filter(k=>!/^https?:\/\//i.test(k)))];
  if(storageKeys.length&&supabase){
    try{
      const {data:signedList,error:signErr}=await supabase.storage
        .from(AVATAR_BUCKET)
        .createSignedUrls(storageKeys,AVATAR_SIGNED_URL_TTL);
      if(!signErr&&Array.isArray(signedList)){
        for(const item of signedList){
          if(item?.path&&item?.signedUrl){
            signedByPath.set(item.path,item.signedUrl);
          }
        }
      }
    }catch{}
    // Fallback per-key if batch signing omitted any item
    const missingKeys=storageKeys.filter(k=>!signedByPath.has(k));
    if(missingKeys.length){
      await Promise.all(missingKeys.map(async k=>{
        const url=await signAvatarPath(k);
        if(url)signedByPath.set(k,url);
      }));
    }
  }

  return list.map(p=>{
    const key=authorizedKeys.get(p.id)||null;
    const signedUrl=key
      ? (/^https?:\/\//i.test(key)?key:(signedByPath.get(key)||null))
      : null;
    const copy={...p,avatar_url:signedUrl};
    delete copy._rawAvatarPath;
    return copy;
  });
}

async function selectProfileRowsByIds(ids){
  const unique=[...new Set((Array.isArray(ids)?ids:[ids]).filter(Boolean))];
  if(!unique.length)return [];
  let res=await supabase
    .from('profiles')
    .select('id,username,about,rating,completed_projects,profile_complete,avatar_url,avatar_visibility')
    .in('id',unique);
  if(res.error&&isMissingColumnError(res.error)){
    res=await supabase
      .from('profiles')
      .select('id,username,about,rating,completed_projects,profile_complete')
      .in('id',unique);
  }
  if(res.error)throw res.error;
  return res.data||[];
}

async function selectSingleProfileRow(id){
  if(!id)return null;
  let res=await supabase
    .from('profiles')
    .select('id,username,about,rating,completed_projects,profile_complete,avatar_url,avatar_visibility')
    .eq('id',id)
    .maybeSingle();
  if(res.error&&isMissingColumnError(res.error)){
    res=await supabase
      .from('profiles')
      .select('id,username,about,rating,completed_projects,profile_complete')
      .eq('id',id)
      .maybeSingle();
  }
  if(res.error)throw res.error;
  return res.data||null;
}

async function fetchAllowedAvatarViewers(ownerUserId){
  if(!ownerUserId||!supabase)return [];
  const {data,error}=await supabase
    .from('avatar_allowed_viewers')
    .select('viewer_user_id')
    .eq('owner_user_id',ownerUserId);
  if(error){
    if(isMissingTableError(error))return [];
    throw error;
  }
  const viewerIds=[...new Set((data||[]).map(r=>r.viewer_user_id).filter(Boolean))];
  if(!viewerIds.length)return [];
  const rows=await selectProfileRowsByIds(viewerIds);
  const withAvatars=await attachVisibleAvatars(
    rows.map(r=>({id:r.id,username:r.username,avatar_url:null,avatar_visibility:normalizeAvatarVisibility(r.avatar_visibility),_rawAvatarPath:r.avatar_url||null})),
    ownerUserId
  );
  return withAvatars.map(v=>({
    id:v.id,
    username:v.username,
    avatar_url:v.avatar_url||null
  }));
}

function safeProfile(row,skills=[],requirements=[],optionalRequirements=[],prohibitedRoles=[],ratedStats=null){
  const completedProjects=row.completed_projects||0;
  const ratedProjectsCount=Number(ratedStats?.ratedProjectsCount||0);
  const ratingVisible=ratedProjectsCount>=MIN_RATED_PROJECTS_FOR_PUBLIC_RATING;
  const isNewcomer=!ratingVisible;
  const skillAvg=computeSkillAverage(skills);
  const stored=Number(row.rating);
  const peerAvg=ratedStats?.peerAvg!==null&&ratedStats?.peerAvg!==undefined?Number(ratedStats.peerAvg):null;
  // Server internally treats self-assessed average as the actual rating until rated on 3 distinct projects
  const rating=ratingVisible
    ? (peerAvg!==null&&peerAvg>0?peerAvg:(Number.isFinite(stored)&&stored>0?stored:(skillAvg??0)))
    : (skillAvg!==null?skillAvg:(Number.isFinite(stored)&&stored>0?stored:0));
  return {
    id:row.id,
    username:row.username,
    about:row.about||'',
    avatar_url:null,
    avatar_visibility:normalizeAvatarVisibility(row.avatar_visibility),
    _rawAvatarPath:row.avatar_url||null,
    rating,
    selfAssessedRating:skillAvg,
    ratingSource:ratingVisible?'teammates':'self',
    ratingVisible,
    isNewcomer,
    ratedProjectsCount,
    completedProjects,
    profileComplete:row.profile_complete,
    skills,
    requirements,
    optionalRequirements,
    prohibitedRoles
  };
}

function ownProfile(profile,authUser,allowedViewers=[]){
  const viewers=Array.isArray(allowedViewers)?allowedViewers:[];
  const copy={...profile};
  delete copy._rawAvatarPath;
  return {
    ...copy,
    avatar_visibility:normalizeAvatarVisibility(profile?.avatar_visibility),
    allowedViewerIds:viewers.map(v=>v.id),
    allowedViewers:viewers,
    email:authUser?.email||''
  };
}

async function buildOwnProfileResponse(authUser,preloadedProfile=null){
  const profile=preloadedProfile||(await getProfile(authUser.id,authUser.id));
  const allowedViewers=await fetchAllowedAvatarViewers(authUser.id).catch(()=>[]);
  return ownProfile(profile,authUser,allowedViewers);
}

function sanitizeFallbackUsername(authUser){
  const raw=String(authUser?.user_metadata?.username||'').trim();
  if(usernameSchema.safeParse(raw).success)return raw;
  const emailPrefix=String(authUser?.email||'member').split('@')[0].replace(/[^\p{L}\p{N}_.-]/gu,'').slice(0,16)||'member';
  const suffix=String(authUser?.id||'').replace(/-/g,'').slice(0,5)||'12345';
  const candidate=`${emailPrefix}_${suffix}`.slice(0,24);
  return candidate.length>=3?candidate:`user_${suffix}`;
}

async function getProfile(id,requesterId=id){
  const [p,skills,reqRows,ratedMap]=await Promise.all([
    selectSingleProfileRow(id),
    fetchSkillsForIds([id]),
    fetchRequirementsForIds([id]),
    fetchRatedProjectStats([id])
  ]);
  if(!p)return null;
  const {requirements,optionalRequirements,prohibitedRoles}=splitRequirements(reqRows);
  const raw=safeProfile(
    p,
    skills.map(({role,selfRating})=>({role,selfRating})),
    requirements,
    optionalRequirements,
    prohibitedRoles,
    ratedMap.get(id)||null
  );
  const visibleAvatar=await getVisibleAvatar(raw,requesterId);
  delete raw._rawAvatarPath;
  raw.avatar_url=visibleAvatar;
  return raw;
}

async function ensureProfileForAuthUser(authUser){
  const existing=await getProfile(authUser.id,authUser.id);
  if(existing)return existing;
  let candidate=sanitizeFallbackUsername(authUser);
  for(let attempt=0;attempt<4;attempt++){
    const {data,error}=await supabase
      .from('profiles')
      .insert({id:authUser.id,username:candidate,password_hash:'supabase-auth'})
      .select('id,username,about,rating,completed_projects,profile_complete')
      .single();
    if(!error&&data){
      const prof=safeProfile(data);
      delete prof._rawAvatarPath;
      return prof;
    }
    if(error?.code==='23505'){
      const found=await getProfile(authUser.id,authUser.id);
      if(found)return found;
      const suffix=String(Math.floor(1000+Math.random()*9000));
      candidate=`${candidate.slice(0,19)}_${suffix}`;
      continue;
    }
    throw error;
  }
  throw new Error('Could not initialize user profile.');
}

async function currentProject(profileId){
  const {data,error}=await supabase
    .from('project_members')
    .select('project_id,projects!inner(id,name,idea,status,created_at)')
    .eq('profile_id',profileId)
    .is('left_at',null)
    .eq('projects.status','active')
    .maybeSingle();
  if(error)throw error;
  return data?.projects||null;
}

function extractBearer(req){
  const value=req.headers.authorization||'';
  return value.startsWith('Bearer ')?value.slice(7).trim():'';
}

async function auth(req,res,next){
  try{
    const token=extractBearer(req);
    if(!token)return fail(res,401,'Please sign in again.');
    const {data,error}=await supabase.auth.getUser(token);
    if(error){
      if(isSupabaseFetchError(error)){
        return fail(res,503,formatSupabaseUnavailableMessage(error));
      }
      return fail(res,401,'Your session expired or is invalid. Please sign in again.');
    }
    if(!data?.user){
      return fail(res,401,'Your session expired or is invalid. Please sign in again.');
    }
    req.userId=data.user.id;
    req.authUser=data.user;
    req.accessToken=token;
    next();
  }catch(err){
    if(isSupabaseFetchError(err)){
      return fail(res,503,formatSupabaseUnavailableMessage(err));
    }
    return fail(res,401,'Please sign in again.');
  }
}

async function publicProfiles(ids,requesterId=null){
  if(!ids.length)return [];
  const [rows,skills,reqRows,ratedMap]=await Promise.all([
    selectProfileRowsByIds(ids),
    fetchSkillsForIds(ids),
    fetchRequirementsForIds(ids),
    fetchRatedProjectStats(ids)
  ]);
  const built=rows.map(row=>{
    const {requirements,optionalRequirements,prohibitedRoles}=splitRequirements(reqRows.filter(x=>x.profile_id===row.id));
    return safeProfile(
      row,
      skills.filter(x=>x.profile_id===row.id).map(({role,selfRating})=>({role,selfRating})),
      requirements,
      optionalRequirements,
      prohibitedRoles,
      ratedMap.get(row.id)||null
    );
  });
  return attachVisibleAvatars(built,requesterId);
}

async function availableProfiles(exceptId){
  const {data:active,error}=await supabase
    .from('project_members')
    .select('profile_id,projects!inner(status)')
    .is('left_at',null)
    .eq('projects.status','active');
  if(error)throw error;
  const busy=new Set((active||[]).map(x=>x.profile_id));
  const {data,error:e}=await supabase.from('profiles').select('id').eq('profile_complete',true);
  if(e)throw e;
  return publicProfiles((data||[]).map(x=>x.id).filter(id=>id!==exceptId&&!busy.has(id)),exceptId);
}

function roleMatches(need,skills){
  const found=skills.find(s=>s.role.toLowerCase()===need.role.toLowerCase());
  return Boolean(found&&clampStars(found.selfRating,3)>=clampStars(need.minRating,1));
}

// Prohibited regardless of skill level (1-5 stars)
function hasProhibitedRole(prohibitedRoles,skills){
  if(!prohibitedRoles?.length||!skills?.length)return false;
  const blocked=new Set(prohibitedRoles.map(r=>String(r||'').trim().toLowerCase()).filter(Boolean));
  return skills.some(s=>blocked.has(String(s.role||'').trim().toLowerCase()));
}

function hasExactNeeds(needs,skills){
  return needs.length>0&&needs.every(need=>roleMatches(need,skills));
}

function matchCount(needs,skills){
  return needs.filter(need=>roleMatches(need,skills)).length;
}

async function loadActiveTeams(projectIds=null,requesterId=null){
  let q=supabase
    .from('projects')
    .select('id,name,idea,status,created_by,created_at')
    .eq('status','active')
    .order('created_at',{ascending:false});
  if(Array.isArray(projectIds)){
    if(!projectIds.length)return [];
    q=q.in('id',projectIds);
  }
  const {data:projectRows,error:pErr}=await q;
  if(pErr)throw pErr;
  if(!projectRows?.length)return [];
  const ids=projectRows.map(p=>p.id);
  const {data:memberRows,error:mErr}=await supabase
    .from('project_members')
    .select('project_id,profile_id,joined_at')
    .in('project_id',ids)
    .is('left_at',null)
    .order('joined_at',{ascending:true});
  if(mErr)throw mErr;
  const uniqueMemberIds=[...new Set((memberRows||[]).map(m=>m.profile_id).filter(Boolean))];
  const profiles=await publicProfiles(uniqueMemberIds,requesterId);
  const profileById=new Map(profiles.map(p=>[p.id,p]));
  const membersByProject=new Map();
  for(const row of memberRows||[]){
    const prof=profileById.get(row.profile_id);
    if(!prof)continue;
    const list=membersByProject.get(row.project_id)||[];
    list.push({...prof,joinedAt:row.joined_at,leftAt:null});
    membersByProject.set(row.project_id,list);
  }
  return projectRows
    .map(row=>{
      const members=membersByProject.get(row.id)||[];
      return {
        ...row,
        members,
        teamProfile:computeTeamProfile(members)
      };
    })
    .filter(team=>team.members.length>0);
}

async function syncTeamSnapshot(projectId,requesterId=null){
  if(!projectId)return null;
  const [team]=await loadActiveTeams([projectId],requesterId);
  if(!team)return null;
  const tp=team.teamProfile;
  const {error}=await supabase
    .from('projects')
    .update({
      offered_roles:tp.offeredRoles.map(({role,maxRating,avgRating,count})=>({role,maxRating,avgRating,count})),
      required_roles:tp.requiredRoles.map(({role,minRating,count})=>({role,minRating,count})),
      optional_roles:tp.optionalRoles.map(({role,minRating,count})=>({role,minRating,count})),
      prohibited_roles:tp.prohibitedRoles
    })
    .eq('id',projectId);
  if(error&&!isMissingColumnError(error)){
    // Log-free non-fatal safeguard: live member aggregation always stays authoritative
    console.warn('Could not persist optional team snapshot:',error.code||error.message);
  }
  return team;
}

async function refreshRating(id){
  const [{data:projects},skills,ratedMap]=await Promise.all([
    supabase
      .from('project_members')
      .select('project_id,left_at,projects!inner(status)')
      .eq('profile_id',id),
    fetchSkillsForIds([id]),
    fetchRatedProjectStats([id])
  ]);
  const completed=[...(projects||[])].filter(x=>['completed','dissolved'].includes(x.projects.status)||x.left_at!==null).map(x=>x.project_id);
  const skillAvg=computeSkillAverage(skills);
  const stats=ratedMap.get(id);
  let rating=skillAvg??0;
  if(stats&&stats.ratedProjectsCount>=MIN_RATED_PROJECTS_FOR_PUBLIC_RATING&&stats.peerAvg!==null){
    rating=stats.peerAvg;
  }
  await supabase.from('profiles').update({completed_projects:completed.length,rating:Number(rating.toFixed(2))}).eq('id',id);
}

app.get('/api/health',async(_req,res)=>{
  if(!supabase)return res.json({ok:true,configured:false,reachable:false,reason:'missing_or_invalid_config'});
  try{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),4000);
    const resp=await fetch(`${SUPABASE_URL.replace(/\/+$/,'')}/auth/v1/health`,{
      method:'GET',
      signal:controller.signal
    }).finally(()=>clearTimeout(timer));
    return res.json({ok:true,configured:true,reachable:resp.ok||resp.status<500,status:resp.status});
  }catch(err){
    const code=String(err?.cause?.code||err?.code||err?.name||'FETCH_FAILED');
    return res.json({ok:true,configured:true,reachable:false,reason:code});
  }
});

app.use('/api',(req,res,next)=>{
  if(!supabase)return fail(res,503,'Configure a valid SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in environment variables to use accounts and saved data.');
  next();
});

// Direct account creation (email verification skipped for now; confirmed via server admin API)
app.post('/api/auth/register',rateLimit('register',15,15*60*1000),asyncRoute(async(req,res)=>{
  const input=z.object({
    username:usernameSchema,
    email:emailSchema,
    password:passwordSchema
  }).safeParse(req.body);
  if(!input.success){
    return fail(res,400,'Enter a valid email, a 3–24 character username (letters, numbers, _ . -), and a password of at least 10 characters.');
  }
  const {username,email,password}=input.data;

  const {data:existingUsername,error:nameErr}=await supabase
    .from('profiles')
    .select('id')
    .eq('username_key',username.trim().toLowerCase())
    .maybeSingle();
  if(nameErr){
    if(nameErr.code==='42P01'||nameErr.code==='PGRST205'){
      return fail(res,503,'Database tables are not set up yet. Run supabase/schema.sql in your Supabase SQL Editor first.');
    }
    if(isSupabaseFetchError(nameErr)){
      return fail(res,503,formatSupabaseUnavailableMessage(nameErr));
    }
    throw nameErr;
  }
  if(existingUsername)return fail(res,409,'That username is already taken.');

  const {data:created,error:createErr}=await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm:true,
    user_metadata:{username}
  });
  if(createErr){
    if(isSupabaseFetchError(createErr)){
      return fail(res,503,formatSupabaseUnavailableMessage(createErr));
    }
    const msg=createErr.message||'Could not create your account.';
    const lower=msg.toLowerCase();
    if(lower.includes('already been registered')||lower.includes('already registered')||lower.includes('already exists')||createErr.status===422){
      return fail(res,409,'An account with that email already exists. Try signing in instead.');
    }
    if(lower.includes('invalid api key')||createErr.status===401){
      return fail(res,503,'Supabase rejected the API key. Double-check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }
    return fail(res,createErr.status&&createErr.status>=400&&createErr.status<500?createErr.status:500,msg);
  }

  const authUser=created?.user;
  if(!authUser)return fail(res,500,'Could not create your account.');

  const {data:profileRow,error:profileErr}=await supabase
    .from('profiles')
    .insert({id:authUser.id,username,password_hash:'supabase-auth'})
    .select('id,username,about,rating,completed_projects,profile_complete')
    .single();
  if(profileErr){
    await supabase.auth.admin.deleteUser(authUser.id).catch(()=>{});
    if(profileErr.code==='23505')return fail(res,409,'That username is already taken.');
    throw profileErr;
  }

  const {data:signInData,error:signInErr}=await runAuthAction(client=>client.auth.signInWithPassword({
    email,
    password
  }));
  if(signInErr||!signInData?.session?.access_token){
    return res.status(201).json({
      created:true,
      message:'Account created! Sign in with your email and password to set up your profile.'
    });
  }

  const profile=await buildOwnProfileResponse(signInData.user||authUser,safeProfile(profileRow));
  return res.status(201).json({
    token:signInData.session.access_token,
    refreshToken:signInData.session.refresh_token,
    expiresAt:signInData.session.expires_at,
    profile
  });
}));

app.post('/api/auth/login',rateLimit('login',25,15*60*1000),asyncRoute(async(req,res)=>{
  const input=z.object({
    email:emailSchema,
    password:z.string().min(1).max(128)
  }).safeParse(req.body);
  if(!input.success)return fail(res,400,'Enter a valid email address and your password.');

  const {data,error}=await runAuthAction(client=>client.auth.signInWithPassword({
    email:input.data.email,
    password:input.data.password
  }));
  if(error){
    if(isSupabaseFetchError(error)){
      return fail(res,503,formatSupabaseUnavailableMessage(error));
    }
    const lower=(error.message||'').toLowerCase();
    if(lower.includes('email not confirmed')){
      return fail(res,403,'This older account is still pending email confirmation in Supabase. Confirm or delete it in Authentication → Users, then try again.');
    }
    if(lower.includes('invalid api key')){
      return fail(res,503,'Supabase rejected the API key. Double-check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }
    return fail(res,401,'Email or password was not correct.');
  }
  if(!data?.user||!data?.session?.access_token){
    return fail(res,401,'Email or password was not correct.');
  }

  const ensured=await ensureProfileForAuthUser(data.user);
  res.json({
    token:data.session.access_token,
    refreshToken:data.session.refresh_token,
    expiresAt:data.session.expires_at,
    profile:await buildOwnProfileResponse(data.user,ensured)
  });
}));

app.post('/api/auth/refresh',rateLimit('refresh',40,15*60*1000),asyncRoute(async(req,res)=>{
  const parsed=z.object({refreshToken:z.string().trim().min(10).max(4096)}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Missing refresh token.');
  const {data,error}=await runAuthAction(client=>client.auth.refreshSession({refresh_token:parsed.data.refreshToken}));
  if(error){
    if(isSupabaseFetchError(error)){
      return fail(res,503,formatSupabaseUnavailableMessage(error));
    }
    return fail(res,401,'Session expired. Please sign in again.');
  }
  if(!data?.session?.access_token){
    return fail(res,401,'Session expired. Please sign in again.');
  }
  res.json({
    token:data.session.access_token,
    refreshToken:data.session.refresh_token,
    expiresAt:data.session.expires_at
  });
}));

app.post('/api/auth/logout',asyncRoute(async(req,res)=>{
  const token=extractBearer(req);
  if(token){
    await supabase.auth.admin.signOut(token,'local').catch(()=>{});
  }
  res.json({ok:true});
}));

app.get('/api/me',auth,asyncRoute(async(req,res)=>{
  const profile=await ensureProfileForAuthUser(req.authUser);
  res.json(await buildOwnProfileResponse(req.authUser,profile));
}));

app.put('/api/me/profile',auth,asyncRoute(async(req,res)=>{
  const parsed=profileSchema.safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Check your roles, star ratings (1 to 5), and description fields.');
  const about=parsed.data.about;
  const skills=dedupeRoles(parsed.data.skills);
  const {requirements,optionalRequirements,prohibitedRoles}=normalizeLookingFor(
    parsed.data.requirements,
    parsed.data.optionalRequirements,
    parsed.data.prohibitedRoles
  );
  const existing=await ensureProfileForAuthUser(req.authUser);
  const skillAvg=computeSkillAverage(skills);
  const profilePatch={about,profile_complete:skills.length>0};
  if((existing?.ratedProjectsCount||0)<MIN_RATED_PROJECTS_FOR_PUBLIC_RATING&&skillAvg!==null){
    profilePatch.rating=skillAvg;
  }
  const {error}=await supabase.from('profiles').update(profilePatch).eq('id',req.userId);
  if(error)throw error;
  await replaceSkills(req.userId,skills);
  await replaceRequirements(req.userId,requirements,optionalRequirements,prohibitedRoles);
  const activeProj=await currentProject(req.userId);
  if(activeProj?.id){
    await syncTeamSnapshot(activeProj.id,req.userId).catch(()=>{});
  }
  res.json(await buildOwnProfileResponse(req.authUser));
}));

app.get('/api/profile/avatar-viewer-candidates',auth,asyncRoute(async(req,res)=>{
  const q=String(req.query.q||'').trim().slice(0,80).toLowerCase();
  let query=supabase
    .from('profiles')
    .select('id,username,avatar_url,avatar_visibility,completed_projects')
    .neq('id',req.userId)
    .order('username',{ascending:true})
    .limit(60);
  if(q){
    query=query.ilike('username',`%${q.replace(/[%_]/g,'')}%`);
  }
  let resRows=await query;
  if(resRows.error&&isMissingColumnError(resRows.error)){
    let fb=supabase
      .from('profiles')
      .select('id,username,completed_projects')
      .neq('id',req.userId)
      .order('username',{ascending:true})
      .limit(60);
    if(q)fb=fb.ilike('username',`%${q.replace(/[%_]/g,'')}%`);
    resRows=await fb;
  }
  if(resRows.error)throw resRows.error;
  const withAvatars=await attachVisibleAvatars(
    (resRows.data||[]).map(r=>({
      id:r.id,
      username:r.username,
      completedProjects:r.completed_projects||0,
      avatar_url:null,
      avatar_visibility:normalizeAvatarVisibility(r.avatar_visibility),
      _rawAvatarPath:r.avatar_url||null
    })),
    req.userId
  );
  res.json(withAvatars.map(u=>({
    id:u.id,
    username:u.username,
    avatar_url:u.avatar_url||null,
    completedProjects:u.completedProjects||0
  })));
}));

function parseAllowedViewerIdsInput(raw){
  if(!raw)return [];
  let arr=raw;
  if(typeof raw==='string'){
    const trimmed=raw.trim();
    if(!trimmed)return [];
    try{
      arr=trimmed.startsWith('[')?JSON.parse(trimmed):trimmed.split(',');
    }catch{
      return null;
    }
  }
  if(!Array.isArray(arr))return null;
  const uuidCheck=z.string().uuid();
  const out=[];
  const seen=new Set();
  for(const item of arr){
    const id=String(typeof item==='string'?item:(item?.id||'')).trim();
    if(!id)continue;
    if(!uuidCheck.safeParse(id).success)return null;
    if(!seen.has(id)){
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(0,200);
}

function decodeBase64ImageInput(raw){
  const str=String(raw||'').trim();
  if(!str)return null;
  const match=str.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  const b64=match?match[2].replace(/\s+/g,''):str.replace(/\s+/g,'');
  if(!/^[A-Za-z0-9+/=]+$/.test(b64))return null;
  return Buffer.from(b64,'base64');
}

app.post('/api/profile/avatar',auth,handleAvatarUploadMiddleware,asyncRoute(async(req,res)=>{
  await ensureProfileForAuthUser(req.authUser);

  const rawVisibility=req.body?.visibility??req.body?.avatar_visibility??'public';
  const visParsed=avatarVisibilitySchema.safeParse(rawVisibility);
  if(!visParsed.success){
    return fail(res,400,'Choose visibility: public, team_only, or selected_people.');
  }
  const visibility=visParsed.data;

  const rawAllowed=req.body?.allowedViewerIds??req.body?.allowed_viewer_ids??[];
  const parsedAllowed=parseAllowedViewerIdsInput(rawAllowed);
  if(parsedAllowed===null){
    return fail(res,400,'Allowed viewers must be valid user IDs.');
  }
  const allowedViewerIds=parsedAllowed.filter(id=>id!==req.userId);

  const uploadedFile=
    req.files?.avatar?.[0]||
    req.files?.file?.[0]||
    req.files?.image?.[0]||
    req.file||
    null;

  let imageBuffer=uploadedFile?.buffer||null;
  if(!imageBuffer&&(req.body?.imageDataUrl||req.body?.imageBase64)){
    imageBuffer=decodeBase64ImageInput(req.body.imageDataUrl||req.body.imageBase64);
    if(!imageBuffer)return fail(res,400,'Invalid image data.');
  }

  const profilePatch={avatar_visibility:visibility};

  if(imageBuffer){
    if(imageBuffer.length>AVATAR_MAX_BYTES){
      return fail(res,400,'Profile picture must be 2 MB or smaller.');
    }
    const detectedMime=detectImageMime(imageBuffer);
    if(!detectedMime){
      return fail(res,400,'Upload a valid JPEG, PNG, or WEBP image.');
    }
    const storageKey=req.userId;
    let {error:uploadErr}=await supabase.storage
      .from(AVATAR_BUCKET)
      .upload(storageKey,imageBuffer,{contentType:detectedMime,upsert:true});
    if(uploadErr&&/bucket.*not found|not found/i.test(String(uploadErr.message||''))){
      await supabase.storage.createBucket(AVATAR_BUCKET,{
        public:false,
        fileSizeLimit:AVATAR_MAX_BYTES,
        allowedMimeTypes:['image/jpeg','image/png','image/webp']
      }).catch(()=>{});
      ({error:uploadErr}=await supabase.storage
        .from(AVATAR_BUCKET)
        .upload(storageKey,imageBuffer,{contentType:detectedMime,upsert:true}));
    }
    if(uploadErr){
      return fail(res,502,uploadErr.message||'Could not upload profile picture to storage.');
    }
    profilePatch.avatar_url=storageKey;
  }

  const {error:upErr}=await supabase
    .from('profiles')
    .update(profilePatch)
    .eq('id',req.userId);
  if(upErr){
    if(isMissingColumnError(upErr)){
      return fail(res,503,'Profile avatar columns are not present in the database yet.');
    }
    throw upErr;
  }

  // Replace allow-list rows when selected_people is selected; clear otherwise
  const {error:delAllowErr}=await supabase
    .from('avatar_allowed_viewers')
    .delete()
    .eq('owner_user_id',req.userId);
  if(delAllowErr&&!isMissingTableError(delAllowErr))throw delAllowErr;

  if(visibility==='selected_people'&&allowedViewerIds.length&&!delAllowErr){
    const {data:validProfiles,error:vpErr}=await supabase
      .from('profiles')
      .select('id')
      .in('id',allowedViewerIds);
    if(vpErr)throw vpErr;
    const validIds=(validProfiles||[]).map(r=>r.id).filter(id=>id!==req.userId);
    if(validIds.length){
      const {error:insAllowErr}=await supabase
        .from('avatar_allowed_viewers')
        .insert(validIds.map(viewerId=>({owner_user_id:req.userId,viewer_user_id:viewerId})));
      if(insAllowErr)throw insAllowErr;
    }
  }

  const activeProj=await currentProject(req.userId);
  if(activeProj?.id){
    await syncTeamSnapshot(activeProj.id,req.userId).catch(()=>{});
  }

  const fullOwn=await buildOwnProfileResponse(req.authUser);
  res.json(fullOwn);
}));

app.delete('/api/profile/avatar',auth,asyncRoute(async(req,res)=>{
  await ensureProfileForAuthUser(req.authUser);
  await supabase.storage.from(AVATAR_BUCKET).remove([req.userId]).catch(()=>{});
  const {error:upErr}=await supabase
    .from('profiles')
    .update({avatar_url:null})
    .eq('id',req.userId);
  if(upErr&&!isMissingColumnError(upErr))throw upErr;
  await supabase
    .from('avatar_allowed_viewers')
    .delete()
    .eq('owner_user_id',req.userId)
    .catch(()=>{});
  res.json(await buildOwnProfileResponse(req.authUser));
}));

function parseRoleFilterParam(raw){
  if(!raw)return [];
  try{
    const parsed=typeof raw==='string'?JSON.parse(raw):raw;
    if(!Array.isArray(parsed))return [];
    return parsed
      .slice(0,25)
      .map(item=>({
        role:String(item?.role||'').trim().slice(0,60),
        minRating:clampStars(item?.minRating,1)
      }))
      .filter(item=>item.role.length>0);
  }catch{
    return [];
  }
}

function matchedRoleNames(needs,skills){
  if(!Array.isArray(needs)||!needs.length||!Array.isArray(skills)||!skills.length)return [];
  return needs.filter(need=>roleMatches(need,skills)).map(need=>need.role);
}

app.get('/api/people/suggestions',auth,asyncRoute(async(req,res)=>{
  const me=await getProfile(req.userId);
  if(!me?.profileComplete)return fail(res,409,'Finish your profile first.');
  if(await currentProject(req.userId))return res.json([]);
  const [rawCandidates,blocks]=await Promise.all([
    availableProfiles(req.userId),
    loadBlockRelations(req.userId)
  ]);
  const candidates=rawCandidates.filter(person=>!blocks.eitherBlocked.has(person.id));
  const matches=candidates
    .filter(person=>
      !hasProhibitedRole(me.prohibitedRoles,person.skills)&&
      !hasProhibitedRole(person.prohibitedRoles,me.skills)&&
      hasExactNeeds(me.requirements,person.skills)&&
      hasExactNeeds(person.requirements,me.skills)
    )
    .map(person=>{
      const reqHits=matchedRoleNames(me.requirements,person.skills);
      const optHits=matchedRoleNames(me.optionalRequirements,person.skills);
      return {
        person,
        sortRating:Number(person.rating||0),
        sortCompleted:Number(person.completedProjects||0),
        coverage:reqHits.length,
        matchCount:reqHits.length+matchCount(person.requirements,me.skills),
        optionalMatched:optHits.length,
        mutualOptionalCount:optHits.length+matchCount(person.optionalRequirements,me.skills),
        matchedRequiredRoles:reqHits,
        matchedOptionalRoles:optHits
      };
    });
  matches.sort((a,b)=>b.mutualOptionalCount-a.mutualOptionalCount||b.sortRating-a.sortRating||b.sortCompleted-a.sortCompleted);
  res.json(matches.map(m=>({
    ...redactProfileForViewer(m.person,req.userId),
    coverage:m.coverage,
    matchCount:m.matchCount,
    optionalMatched:m.optionalMatched,
    mutualOptionalCount:m.mutualOptionalCount,
    matchedRequiredRoles:m.matchedRequiredRoles,
    matchedOptionalRoles:m.matchedOptionalRoles
  })));
}));

app.get('/api/people/search',auth,asyncRoute(async(req,res)=>{
  const q=String(req.query.q||'').trim().slice(0,100).toLowerCase();
  const role=String(req.query.role||'').trim();
  const minRating=req.query.minRating!==undefined?clampStars(req.query.minRating,1):1;
  const rawMinProfile=Number(req.query.minProfileRating);
  const minProfileRating=Number.isFinite(rawMinProfile)&&rawMinProfile>0&&rawMinProfile<=5?rawMinProfile:0;
  const requiredFilters=parseRoleFilterParam(req.query.required);
  const optionalFilters=parseRoleFilterParam(req.query.optional);
  const matchAll=req.query.matchAll==='1'||req.query.matchAll==='true';
  const sortMode=['match','rating','projects','name'].includes(String(req.query.sort||''))
    ? String(req.query.sort)
    : 'rating';
  const wantMeta=req.query.meta==='1'||req.query.meta==='true';
  const wantTeamFit=req.query.includeTeamFit==='1'||req.query.includeTeamFit==='true';

  const rawExclude=req.query.exclude;
  let excludedRoles=[];
  if(typeof rawExclude==='string'&&rawExclude.trim().startsWith('[')){
    try{
      const arr=JSON.parse(rawExclude);
      if(Array.isArray(arr))excludedRoles=arr.slice(0,40).map(r=>String(r||'').trim()).filter(Boolean);
    }catch{excludedRoles=[];}
  }else{
    excludedRoles=(Array.isArray(rawExclude)?rawExclude:String(rawExclude||'').split(','))
      .slice(0,40)
      .map(r=>String(r||'').trim())
      .filter(Boolean);
  }

  const [rawAvailable,blocks]=await Promise.all([
    availableProfiles(req.userId),
    loadBlockRelations(req.userId)
  ]);
  const allAvailable=rawAvailable.filter(p=>!blocks.eitherBlocked.has(p.id));
  let activeTeamProfile=null;
  if(wantTeamFit){
    const activeProj=await currentProject(req.userId);
    if(activeProj?.id){
      const [team]=await loadActiveTeams([activeProj.id],req.userId);
      activeTeamProfile=team?.teamProfile||null;
    }
  }

  let excludedByProhibited=0;
  const scored=[];
  for(const p of allAvailable){
    const matchesText=!q||
      p.username.toLowerCase().includes(q)||
      (p.about||'').toLowerCase().includes(q)||
      p.skills.some(s=>s.role.toLowerCase().includes(q))||
      (p.requirements||[]).some(r=>r.role.toLowerCase().includes(q));
    if(!matchesText)continue;
    if(role&&!p.skills.some(s=>s.role.toLowerCase()===role.toLowerCase()&&clampStars(s.selfRating,3)>=minRating)){
      continue;
    }
    if(minProfileRating>0&&Number(p.rating||0)<minProfileRating){
      continue;
    }
    const reqHits=matchedRoleNames(requiredFilters,p.skills);
    const optHits=matchedRoleNames(optionalFilters,p.skills);
    if(requiredFilters.length){
      const passesReq=matchAll?reqHits.length===requiredFilters.length:reqHits.length>0;
      if(!passesReq)continue;
    }
    if(excludedRoles.length&&hasProhibitedRole(excludedRoles,p.skills)){
      excludedByProhibited+=1;
      continue;
    }
    scored.push({
      person:p,
      sortRating:Number(p.rating||0),
      sortCompleted:Number(p.completedProjects||0),
      coverage:reqHits.length,
      optionalMatched:optHits.length,
      matchedRequiredRoles:reqHits,
      matchedOptionalRoles:optHits,
      teamFit:activeTeamProfile?summarizeTeamFit(p,activeTeamProfile):undefined
    });
  }

  const cmpRating=(a,b)=>b.sortRating-a.sortRating||b.sortCompleted-a.sortCompleted;
  scored.sort((a,b)=>{
    if(sortMode==='projects')return b.sortCompleted-a.sortCompleted||cmpRating(a,b)||a.person.username.localeCompare(b.person.username);
    if(sortMode==='name')return a.person.username.localeCompare(b.person.username);
    if(sortMode==='match')return (b.coverage-a.coverage)||(b.optionalMatched-a.optionalMatched)||cmpRating(a,b)||a.person.username.localeCompare(b.person.username);
    return cmpRating(a,b)||a.person.username.localeCompare(b.person.username);
  });

  const redacted=scored.map(item=>({
    ...redactProfileForViewer(item.person,req.userId),
    coverage:item.coverage,
    optionalMatched:item.optionalMatched,
    matchedRequiredRoles:item.matchedRequiredRoles,
    matchedOptionalRoles:item.matchedOptionalRoles,
    ...(item.teamFit!==undefined?{teamFit:item.teamFit}:{})
  }));

  if(wantMeta){
    return res.json({
      rows:redacted,
      totalAvailable:allAvailable.length,
      excludedByProhibited
    });
  }
  res.json(redacted);
}));

async function enrichInviteRows(rows,viewerId=null){
  if(!rows?.length)return [];
  const profileIds=[...new Set(rows.flatMap(r=>[r.sender_id,r.recipient_id]).filter(Boolean))];
  const teamRows=rows.filter(r=>r.project_id&&(r.status==='pending'||r.status==='chat_only'));
  const teamProjectIds=[...new Set(teamRows.map(r=>r.project_id))];
  const teamRecipients=[...new Set(teamRows.map(r=>r.recipient_id))];

  const [profiles,jrRes,memRes]=await Promise.all([
    publicProfiles(profileIds,viewerId),
    teamProjectIds.length&&teamRecipients.length
      ? (async()=>{
          let q=await supabase
            .from('join_requests')
            .select('id,project_id,candidate_id,status,origin')
            .in('project_id',teamProjectIds)
            .in('candidate_id',teamRecipients)
            .eq('status','selected');
          if(q.error&&isMissingColumnError(q.error)){
            q=await supabase
              .from('join_requests')
              .select('id,project_id,candidate_id,status')
              .in('project_id',teamProjectIds)
              .in('candidate_id',teamRecipients)
              .eq('status','selected');
          }
          return q;
        })()
      : Promise.resolve({data:[],error:null}),
    teamProjectIds.length&&teamRecipients.length
      ? supabase
          .from('project_members')
          .select('project_id,profile_id')
          .in('project_id',teamProjectIds)
          .in('profile_id',teamRecipients)
          .is('left_at',null)
      : Promise.resolve({data:[],error:null})
  ]);

  const byId=new Map(profiles.map(p=>[p.id,redactProfileForViewer(p,viewerId)]));
  const selectedJrMap=new Map((jrRes?.data||[]).map(j=>[`${j.project_id}:${j.candidate_id}`,j]));
  const activeMemberSet=new Set((memRes?.data||[]).map(m=>`${m.project_id}:${m.profile_id}`));

  return rows.map(row=>{
    const pairKey=row.project_id?`${row.project_id}:${row.recipient_id}`:'';
    const jr=pairKey?selectedJrMap.get(pairKey):null;
    const isApprovedProposal=Boolean(
      row.project_id&&
      (row.status==='pending'||row.status==='chat_only')&&
      (
        memoryApprovedProposalInvites.has(row.id)||
        (
          jr&&
          jr.status==='selected'&&
          !activeMemberSet.has(pairKey)&&
          (jr.origin?jr.origin==='proposal':memoryJoinRequestMetaByPair.get(pairKey)?.origin!=='applicant')
        )
      )
    );
    return {
      ...row,
      approvedProposal:isApprovedProposal,
      senderProfile:byId.get(row.sender_id)||null,
      recipientProfile:byId.get(row.recipient_id)||null
    };
  });
}

app.post('/api/invites',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({
    recipientId:z.string().uuid(),
    idea:z.string().trim().min(10).max(500),
    source:z.enum(['suggestion','search','team']),
    projectId:z.string().uuid().optional()
  }).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Write a project idea of at least 10 characters.');
  if(parsed.data.recipientId===req.userId)return fail(res,400,'Choose another member.');

  const recipient=await getProfile(parsed.data.recipientId,req.userId);
  if(!recipient||!recipient.profileComplete)return fail(res,404,'Member profile not found.');
  if(await isBlockedBetween(req.userId,parsed.data.recipientId)){
    return fail(res,403,'You cannot send an invitation because one of you has blocked the other.');
  }

  if(parsed.data.projectId){
    const {data:memberRow}=await supabase
      .from('project_members')
      .select('profile_id')
      .eq('project_id',parsed.data.projectId)
      .eq('profile_id',req.userId)
      .is('left_at',null)
      .maybeSingle();
    if(!memberRow)return fail(res,403,'Only current project members can send a team invite.');
  }else if(await currentProject(req.userId)){
    return fail(res,409,'You are already working on a project.');
  }

  if(await currentProject(parsed.data.recipientId))return fail(res,409,'That member is already working on a project.');

  let dupQuery=supabase
    .from('invites')
    .select('id')
    .eq('sender_id',req.userId)
    .eq('recipient_id',parsed.data.recipientId)
    .eq('status','pending');
  dupQuery=parsed.data.projectId?dupQuery.eq('project_id',parsed.data.projectId):dupQuery.is('project_id',null);
  const {data:existing}=await dupQuery.maybeSingle();
  if(existing)return fail(res,409,'You already have a pending invitation to this member.');

  const {data,error}=await supabase
    .from('invites')
    .insert({sender_id:req.userId,recipient_id:parsed.data.recipientId,idea:parsed.data.idea,source:parsed.data.projectId?'team':parsed.data.source,project_id:parsed.data.projectId||null})
    .select()
    .single();
  if(error)throw error;
  const [enriched]=await enrichInviteRows([data],req.userId);
  res.status(201).json(enriched||data);
}));

app.get('/api/invites/sent',auth,asyncRoute(async(req,res)=>{
  const statusFilter=z.enum(['pending','accepted','chat_only','passed','expired']).safeParse(req.query.status);
  let query=supabase
    .from('invites')
    .select('*')
    .eq('sender_id',req.userId)
    .order('created_at',{ascending:false})
    .limit(100);
  if(statusFilter.success)query=query.eq('status',statusFilter.data);
  const [{data,error},blocks]=await Promise.all([query,loadBlockRelations(req.userId)]);
  if(error)throw error;
  const visible=(data||[]).filter(r=>!blocks.eitherBlocked.has(r.recipient_id));
  res.json(await enrichInviteRows(visible,req.userId));
}));

app.get('/api/invites',auth,asyncRoute(async(req,res)=>{
  const statusFilter=z.enum(['pending','accepted','chat_only','passed','expired']).safeParse(req.query.status);
  let query=supabase
    .from('invites')
    .select('*')
    .eq('recipient_id',req.userId)
    .order('created_at',{ascending:false})
    .limit(100);
  if(statusFilter.success)query=query.eq('status',statusFilter.data);
  const [{data,error},blocks]=await Promise.all([query,loadBlockRelations(req.userId)]);
  if(error)throw error;
  const visible=(data||[]).filter(r=>!blocks.eitherBlocked.has(r.sender_id));
  res.json(await enrichInviteRows(visible,req.userId));
}));

app.post('/api/invites/:id/respond',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.id);
  if(!idCheck.success)return fail(res,400,'Invalid invite ID.');
  const choice=z.enum(['accept','chat_only','pass']).safeParse(req.body.choice);
  if(!choice.success)return fail(res,400,'Choose accept, chat only, or pass.');
  const {data:invite,error}=await supabase
    .from('invites')
    .select('*')
    .eq('id',idCheck.data)
    .eq('recipient_id',req.userId)
    .in('status',['pending','chat_only'])
    .maybeSingle();
  if(error)throw error;
  if(!invite)return fail(res,404,'Invite not found.');
  if(await isBlockedBetween(req.userId,invite.sender_id)){
    return fail(res,403,'This invitation is unavailable because one of you has blocked the other.');
  }
  if(invite.status==='chat_only'&&choice.data==='chat_only'){
    return res.json({status:'chat_only',project:null});
  }
  let project=null;
  let joinedDirectly=false;
  if(invite.project_id&&(choice.data==='accept'||choice.data==='pass')){
    let prevJrRes=await supabase
      .from('join_requests')
      .select('id,status,origin')
      .eq('project_id',invite.project_id)
      .eq('candidate_id',req.userId)
      .maybeSingle();
    if(prevJrRes.error&&isMissingColumnError(prevJrRes.error)){
      prevJrRes=await supabase
        .from('join_requests')
        .select('id,status')
        .eq('project_id',invite.project_id)
        .eq('candidate_id',req.userId)
        .maybeSingle();
    }
    const prevJr=prevJrRes.data||null;
    const pairKey=`${invite.project_id}:${req.userId}`;
    const isApprovedProposal=Boolean(
      memoryApprovedProposalInvites.has(invite.id)||
      (prevJr?.status==='selected'&&(prevJr.origin?prevJr.origin==='proposal':memoryJoinRequestMetaByPair.get(pairKey)?.origin!=='applicant'))
    );

    if(choice.data==='pass'){
      if(isApprovedProposal&&prevJr?.id){
        await supabase.from('join_requests').update({status:'candidate_declined'}).eq('id',prevJr.id);
        const [recipientProf]=await publicProfiles([req.userId],req.userId);
        await postProjectSystemMessage(
          invite.project_id,
          `${recipientProf?.username||'Candidate'} declined the team proposal invitation.`
        );
      }
      memoryApprovedProposalInvites.delete(invite.id);
    }else if(choice.data==='accept'){
      if(await currentProject(req.userId))return fail(res,409,'Finish or leave your current project before accepting.');
      const [team]=await loadActiveTeams([invite.project_id],req.userId);
      if(!team)return fail(res,409,'This team project is no longer active.');
      const blocks=await loadBlockRelations(req.userId);
      if(team.members.some(m=>blocks.eitherBlocked.has(m.id))){
        return fail(res,403,'Cannot join this team because a block exists with a current member.');
      }

      if(isApprovedProposal){
        const me=await getProfile(req.userId,req.userId);
        const matchCheck=evaluateTeamMatch(me,team.teamProfile);
        if(
          matchCheck.reason==='team_prohibits_user_role'||
          matchCheck.reason==='user_prohibits_team_required'||
          matchCheck.reason==='user_prohibits_team_offered'
        ){
          return fail(res,409,'Cannot join this team because a role preference or prohibited role now conflicts.');
        }
        const joinedAt=new Date().toISOString();
        let upRes=await supabase
          .from('project_members')
          .upsert({project_id:invite.project_id,profile_id:req.userId,joined_at:joinedAt,left_at:null,left_reason:null},{onConflict:'project_id,profile_id'});
        if(upRes.error&&isMissingColumnError(upRes.error)){
          upRes=await supabase
            .from('project_members')
            .upsert({project_id:invite.project_id,profile_id:req.userId,joined_at:joinedAt,left_at:null},{onConflict:'project_id,profile_id'});
        }
        if(upRes.error)throw upRes.error;
        memoryLeftReasons.delete(pairKey);
        memoryApprovedProposalInvites.delete(invite.id);
        await supabase
          .from('join_requests')
          .update({status:'not_selected'})
          .eq('candidate_id',req.userId)
          .eq('status','voting');
        project=(await syncTeamSnapshot(invite.project_id,req.userId).catch(()=>null))||team;
        joinedDirectly=true;
        await postProjectSystemMessage(
          invite.project_id,
          `${me?.username||'New member'} accepted the team's approved invitation and joined the team!`
        );
      }else{
        if(prevJr?.id&&prevJr.status!=='voting'){
          await supabase.from('join_votes').delete().eq('request_id',prevJr.id);
        }
        const jr=await upsertJoinRequestRow({
          projectId:invite.project_id,
          candidateId:req.userId,
          origin:'applicant',
          proposedBy:null
        });
        const [senderProf,recipientProf]=await publicProfiles([invite.sender_id,req.userId],req.userId);
        // Record the inviting member's automatic Yes vote if still on the team
        await supabase
          .from('join_votes')
          .upsert({request_id:jr.id,voter_id:invite.sender_id,approve:true},{onConflict:'request_id,voter_id'});
        await postProjectSystemMessage(
          invite.project_id,
          `${recipientProf?.username||'A member'} accepted ${senderProf?.username||'a teammate'}'s team invite and entered the team vote queue.`
        );
        const outcome=await evaluateJoinRequestVote(invite.project_id,jr.id,req.userId).catch(()=>null);
        if(outcome?.outcome==='approved'){
          joinedDirectly=true;
          project=outcome.team||{joinRequest:jr};
        }else{
          project={joinRequest:jr};
        }
      }
    }
  }else if(choice.data==='accept'){
    if(await currentProject(req.userId))return fail(res,409,'Finish or leave your current project before accepting.');
    if(await currentProject(invite.sender_id))return fail(res,409,'The sender is already working on another project.');
    const {data:p,error:e}=await supabase
      .from('projects')
      .insert({name:`${invite.idea.slice(0,60)}`,idea:invite.idea,created_by:invite.sender_id})
      .select()
      .single();
    if(e)throw e;
    await supabase.from('project_members').insert([{project_id:p.id,profile_id:invite.sender_id},{project_id:p.id,profile_id:req.userId}]);
    project=(await syncTeamSnapshot(p.id,req.userId).catch(()=>null))||p;
    joinedDirectly=true;
    const names=(project.members||[]).map(m=>m.username).filter(Boolean);
    await postProjectSystemMessage(
      p.id,
      names.length>=2
        ? `${names.join(' and ')} formed the team. Project chat is ready.`
        : 'Your active project chat is ready.'
    );
  }
  const status=choice.data==='accept'?'accepted':choice.data==='pass'?'passed':'chat_only';
  const {error:e}=await supabase.from('invites').update({status,responded_at:new Date().toISOString()}).eq('id',invite.id);
  if(e)throw e;
  const safeProject=project&&Array.isArray(project.members)?redactTeamForViewer(project,req.userId):project;
  res.json({status,joinedDirectly,project:safeProject});
}));

app.post('/api/projects/:id/invites',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.id);
  if(!idCheck.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({recipientId:z.string().uuid(),idea:z.string().trim().min(10).max(500)}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Write a project idea of at least 10 characters.');
  if(parsed.data.recipientId===req.userId)return fail(res,400,'Choose another member.');
  const {data:m}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',idCheck.data)
    .eq('profile_id',req.userId)
    .is('left_at',null)
    .maybeSingle();
  if(!m)return fail(res,403,'Only current project members can invite someone.');
  const recipient=await getProfile(parsed.data.recipientId,req.userId);
  if(!recipient||!recipient.profileComplete)return fail(res,404,'Member profile not found.');
  if(await isBlockedBetween(req.userId,parsed.data.recipientId)){
    return fail(res,403,'You cannot invite this member because one of you has blocked the other.');
  }
  if(await currentProject(parsed.data.recipientId))return fail(res,409,'That person is already working on a project.');
  const {data:dup}=await supabase
    .from('invites')
    .select('id')
    .eq('project_id',idCheck.data)
    .eq('recipient_id',parsed.data.recipientId)
    .eq('status','pending')
    .maybeSingle();
  if(dup)return fail(res,409,'Your project already has a pending invitation to this member.');
  const {data,error}=await supabase
    .from('invites')
    .insert({sender_id:req.userId,recipient_id:parsed.data.recipientId,project_id:idCheck.data,idea:parsed.data.idea,source:'team'})
    .select()
    .single();
  if(error)throw error;
  const [enriched]=await enrichInviteRows([data],req.userId);
  res.status(201).json(enriched||data);
}));

app.get('/api/teams/suggestions',auth,asyncRoute(async(req,res)=>{
  const me=await getProfile(req.userId);
  if(!me?.profileComplete)return fail(res,409,'Finish your profile first.');
  const active=await currentProject(req.userId);
  if(active){
    return res.json({
      teams:[],
      stats:{
        onActiveProject:true,
        totalActiveTeams:0,
        matchedCount:0,
        hiddenByTeamProhibited:0,
        hiddenByUserProhibitsRequired:0,
        hiddenByUserProhibitsOffered:0,
        hiddenByNoMutualFit:0
      }
    });
  }
  const [allTeams,myReqRes,blocks]=await Promise.all([
    loadActiveTeams(null,req.userId),
    supabase
      .from('join_requests')
      .select('id,project_id,status')
      .eq('candidate_id',req.userId)
      .eq('status','voting'),
    loadBlockRelations(req.userId)
  ]);
  if(myReqRes.error)throw myReqRes.error;
  const pendingByProject=new Map((myReqRes.data||[]).map(r=>[r.project_id,r]));
  const otherTeams=allTeams.filter(
    team=>!team.members.some(m=>m.id===req.userId)&&!team.members.some(m=>blocks.eitherBlocked.has(m.id))
  );

  const stats={
    onActiveProject:false,
    totalActiveTeams:otherTeams.length,
    matchedCount:0,
    hiddenByTeamProhibited:0,
    hiddenByUserProhibitsRequired:0,
    hiddenByUserProhibitsOffered:0,
    hiddenByNoMutualFit:0
  };
  const suggested=[];
  for(const team of otherTeams){
    const result=evaluateTeamMatch(me,team.teamProfile);
    if(!result.eligible){
      if(result.reason==='team_prohibits_user_role')stats.hiddenByTeamProhibited+=1;
      else if(result.reason==='user_prohibits_team_required')stats.hiddenByUserProhibitsRequired+=1;
      else if(result.reason==='user_prohibits_team_offered')stats.hiddenByUserProhibitsOffered+=1;
      else stats.hiddenByNoMutualFit+=1;
      continue;
    }
    const pendingReq=pendingByProject.get(team.id);
    suggested.push({
      id:team.id,
      name:team.name,
      idea:team.idea,
      status:team.status,
      created_at:team.created_at,
      members:team.members,
      teamProfile:team.teamProfile,
      match:result,
      joinRequestStatus:pendingReq?'voting':null,
      joinRequestId:pendingReq?.id||null
    });
  }
  suggested.sort(compareTeamSuggestions);
  stats.matchedCount=suggested.length;
  const redactedTeams=suggested.map(item=>({
    ...item,
    members:item.members.map(m=>redactProfileForViewer(m,req.userId)),
    teamProfile:redactTeamProfileForViewer(item.teamProfile,item.members),
    match:redactTeamMatchForViewer(item.match)
  }));
  res.json({teams:redactedTeams,stats});
}));

app.post('/api/projects/:id/join-requests',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.id);
  if(!idCheck.success)return fail(res,400,'Invalid team ID.');
  const me=await getProfile(req.userId);
  if(!me?.profileComplete)return fail(res,409,'Finish your profile first.');
  if(await currentProject(req.userId))return fail(res,409,'Finish or leave your current project before requesting to join a team.');
  const [team]=await loadActiveTeams([idCheck.data],req.userId);
  if(!team)return fail(res,404,'Active team not found.');
  if(team.members.some(m=>m.id===req.userId))return fail(res,409,'You are already a member of this team.');
  const blocks=await loadBlockRelations(req.userId);
  if(team.members.some(m=>blocks.eitherBlocked.has(m.id))){
    return fail(res,403,'You cannot request to join this team because a member and you have blocked each other.');
  }

  const check=evaluateTeamMatch(me,team.teamProfile);
  if(check.reason==='team_prohibits_user_role'){
    return fail(res,409,'Cannot request to join: one of your roles is prohibited by this team.');
  }
  if(check.reason==='user_prohibits_team_required'){
    return fail(res,409,'Cannot request to join: you prohibit a role required by this team.');
  }
  if(check.reason==='user_prohibits_team_offered'){
    return fail(res,409,'Cannot request to join: you prohibit a role offered by this team.');
  }

  const {data:existing}=await supabase
    .from('join_requests')
    .select('id,status')
    .eq('project_id',idCheck.data)
    .eq('candidate_id',req.userId)
    .maybeSingle();
  if(existing&&existing.status==='voting'){
    return fail(res,409,'You already have a pending join request for this team.');
  }
  if(existing?.id){
    await supabase.from('join_votes').delete().eq('request_id',existing.id);
  }
  const jr=await upsertJoinRequestRow({
    projectId:idCheck.data,
    candidateId:req.userId,
    origin:'applicant',
    proposedBy:null
  });
  res.status(201).json(jr);
}));

app.delete('/api/projects/:id/join-requests/me',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.id);
  if(!idCheck.success)return fail(res,400,'Invalid team ID.');
  const {data:existing,error:findErr}=await supabase
    .from('join_requests')
    .select('id,status')
    .eq('project_id',idCheck.data)
    .eq('candidate_id',req.userId)
    .eq('status','voting')
    .maybeSingle();
  if(findErr)throw findErr;
  if(!existing)return fail(res,404,'No pending join request found for this team.');
  const {error:delErr}=await supabase
    .from('join_requests')
    .delete()
    .eq('id',existing.id)
    .eq('candidate_id',req.userId)
    .eq('status','voting');
  if(delErr)throw delErr;
  res.json({ok:true,id:existing.id});
}));

app.get('/api/projects/history',auth,asyncRoute(async(req,res)=>{
  const items=await buildProjectHistoryForUser(req.userId);
  const pendingRatingsTotal=items.reduce((sum,p)=>sum+(p.pendingRatingCount||0),0);
  res.json({projects:items,pendingRatingsTotal});
}));

app.get('/api/projects/current',auth,asyncRoute(async(req,res)=>{
  const p=await currentProject(req.userId);
  if(!p)return res.json(null);
  const [team]=await loadActiveTeams([p.id],req.userId);
  if(!team)return res.json(null);
  const activeIds=team.members.map(m=>m.id);
  const [closeVotesMap,kickProposals,historyList]=await Promise.all([
    getCloseVotesMap(p.id),
    enrichKickProposals(p.id,activeIds,req.userId).catch(()=>[]),
    buildProjectHistoryForUser(req.userId,[p.id]).catch(()=>[])
  ]);
  const hist=historyList[0]||null;
  const closeVote=evaluateCloseVotes(closeVotesMap,activeIds);
  const safeTeam=redactTeamForViewer(team,req.userId);
  res.json({
    ...safeTeam,
    allMembers:hist?.allMembers||safeTeam.members,
    ratableMembers:hist?.ratableMembers||[],
    nonOverlappingMembers:hist?.nonOverlappingMembers||[],
    myRatings:hist?.myRatings||{},
    myMembership:hist?.myMembership||null,
    closeVote,
    kickProposals,
    kickThreshold:kickVoteThreshold(activeIds.length)
  });
}));

app.get('/api/projects/:id/join-requests',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.id);
  if(!idCheck.success)return fail(res,400,'Invalid project ID.');
  const {data:m}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',idCheck.data)
    .eq('profile_id',req.userId)
    .is('left_at',null)
    .maybeSingle();
  if(!m)return fail(res,403,'Project members only.');
  const {data,error}=await supabase
    .from('join_requests')
    .select('*,votes:join_votes(voter_id,approve)')
    .eq('project_id',idCheck.data)
    .eq('status','voting');
  if(error)throw error;
  const rows=data||[];
  const candidateIds=[...new Set(rows.map(r=>r.candidate_id).filter(Boolean))];
  const [profiles,teams]=await Promise.all([
    publicProfiles(candidateIds,req.userId),
    loadActiveTeams([idCheck.data],req.userId).catch(()=>[])
  ]);
  const teamProfile=teams[0]?.teamProfile||null;
  const byId=new Map(profiles.map(p=>[p.id,p]));
  res.json(rows.map(r=>{
    const raw=byId.get(r.candidate_id)||null;
    const fit=raw&&teamProfile?summarizeTeamFit(raw,teamProfile):null;
    return {
      ...r,
      origin:resolveJoinRequestOrigin(r,idCheck.data),
      candidateProfile:raw?redactProfileForViewer(raw,req.userId):null,
      teamFit:fit
    };
  }));
}));

app.post('/api/projects/:id/nominate',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({candidateId:z.string().uuid()}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Choose a valid member to propose.');
  if(parsed.data.candidateId===req.userId)return fail(res,400,'You are already on this team.');

  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);

  const [team]=await loadActiveTeams([projectId.data],req.userId);
  if(!team)return fail(res,404,'Active team not found.');
  if(team.members.some(m=>m.id===parsed.data.candidateId)){
    return fail(res,409,'That person is already a member of your team.');
  }

  const candidate=await getProfile(parsed.data.candidateId,req.userId);
  if(!candidate||!candidate.profileComplete){
    return fail(res,404,'Member profile not found or incomplete.');
  }
  const candBlocks=await loadBlockRelations(parsed.data.candidateId);
  if(team.members.some(m=>candBlocks.eitherBlocked.has(m.id))){
    return fail(res,403,'Cannot propose this member because a block exists between them and someone on the team.');
  }
  if(await currentProject(parsed.data.candidateId)){
    return fail(res,409,'That person is already working on an active project.');
  }

  // Enforce the same prohibited-role protections server-side
  const matchCheck=evaluateTeamMatch(candidate,team.teamProfile);
  if(matchCheck.reason==='team_prohibits_user_role'){
    return fail(res,409,`Cannot propose ${candidate.username}: they hold a role prohibited by your team.`);
  }
  if(matchCheck.reason==='user_prohibits_team_required'){
    return fail(res,409,`Cannot propose ${candidate.username}: they prohibit a role required by your team.`);
  }
  if(matchCheck.reason==='user_prohibits_team_offered'){
    return fail(res,409,`Cannot propose ${candidate.username}: they prohibit a role offered by your team.`);
  }

  const {data:existing}=await supabase
    .from('join_requests')
    .select('id,status')
    .eq('project_id',projectId.data)
    .eq('candidate_id',parsed.data.candidateId)
    .maybeSingle();
  if(existing?.status==='voting'){
    return fail(res,409,`${candidate.username} is already waiting in the team vote queue.`);
  }
  if(existing?.id){
    await supabase.from('join_votes').delete().eq('request_id',existing.id);
  }

  const jr=await upsertJoinRequestRow({
    projectId:projectId.data,
    candidateId:parsed.data.candidateId,
    origin:'proposal',
    proposedBy:req.userId
  });

  // Nominator automatically casts an initial Yes vote
  const {error:voteErr}=await supabase
    .from('join_votes')
    .upsert({request_id:jr.id,voter_id:req.userId,approve:true},{onConflict:'request_id,voter_id'});
  if(voteErr)throw voteErr;

  const nominator=team.members.find(m=>m.id===req.userId);
  await postProjectSystemMessage(
    projectId.data,
    `${nominator?.username||'A teammate'} proposed inviting ${candidate.username} by team vote.`
  );

  const result=await evaluateJoinRequestVote(projectId.data,jr.id,req.userId);
  const safeResult={
    ...result,
    ...(result.candidate?{candidate:redactProfileForViewer(result.candidate,req.userId)}:{}),
    ...(result.selected?{selected:redactProfileForViewer(result.selected,req.userId)}:{}),
    ...(result.team?{team:redactTeamForViewer(result.team,req.userId)}:{})
  };
  res.status(201).json({
    request:{
      ...jr,
      origin:'proposal',
      candidateProfile:safeResult.candidate||safeResult.selected||null,
      teamFit:summarizeTeamFit(candidate,team.teamProfile),
      votes:Object.entries(result.votes||{}).map(([voter_id,approve])=>({voter_id,approve}))
    },
    ...safeResult
  });
}));

app.delete('/api/projects/:id/join-requests/:requestId',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  const requestId=z.string().uuid().safeParse(req.params.requestId);
  if(!projectId.success||!requestId.success)return fail(res,400,'Invalid request ID.');
  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);
  const {data:existing,error:findErr}=await supabase
    .from('join_requests')
    .select('id,candidate_id,status')
    .eq('id',requestId.data)
    .eq('project_id',projectId.data)
    .eq('status','voting')
    .maybeSingle();
  if(findErr)throw findErr;
  if(!existing)return fail(res,404,'Waiting candidate not found.');
  const {error:delErr}=await supabase
    .from('join_requests')
    .delete()
    .eq('id',existing.id)
    .eq('project_id',projectId.data)
    .eq('status','voting');
  if(delErr)throw delErr;
  res.json({ok:true,id:existing.id});
}));

app.post('/api/projects/:id/join-requests/:requestId/vote',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  const requestId=z.string().uuid().safeParse(req.params.requestId);
  if(!projectId.success||!requestId.success)return fail(res,400,'Invalid request ID.');
  const parsed=z.object({approve:z.boolean()}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Choose approve or pass.');
  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);
  const {data:request}=await supabase
    .from('join_requests')
    .select('id,project_id,status')
    .eq('id',requestId.data)
    .eq('project_id',projectId.data)
    .maybeSingle();
  if(!request||request.status!=='voting')return fail(res,404,'Join request not found.');
  const {error}=await supabase
    .from('join_votes')
    .upsert({request_id:request.id,voter_id:req.userId,approve:parsed.data.approve},{onConflict:'request_id,voter_id'});
  if(error)throw error;
  const result=await evaluateJoinRequestVote(projectId.data,request.id,req.userId);
  res.json({
    ok:true,
    ...result,
    ...(result.candidate?{candidate:redactProfileForViewer(result.candidate,req.userId)}:{}),
    ...(result.selected?{selected:redactProfileForViewer(result.selected,req.userId)}:{}),
    ...(result.team?{team:redactTeamForViewer(result.team,req.userId)}:{})
  });
}));

app.get('/api/me/chat-key',auth,asyncRoute(async(req,res)=>{
  const keysMap=await loadUserChatKeys([req.userId]);
  const entry=keysMap.get(req.userId)||null;
  res.json({
    publicKey:entry?.publicKey||null,
    wrappedPrivateKey:entry?.wrappedPrivateKey||null,
    fingerprint:entry?.publicKey?await computeKeyFingerprint(entry.publicKey):'',
    updatedAt:entry?.updatedAt||null
  });
}));

app.put('/api/me/chat-key',auth,asyncRoute(async(req,res)=>{
  const rawPub=req.body?.publicKey;
  const rawWrapped=req.body?.wrappedPrivateKey;
  if(!isValidPublicKeyJwk(rawPub)){
    return fail(res,400,'Invalid ECDH P-256 public key.');
  }
  if(!isValidWrappedPrivateKeyBundle(rawWrapped)){
    return fail(res,400,'Invalid encrypted private key backup bundle.');
  }
  const cleanPub=sanitizePublicKeyJwk(rawPub);
  const saved=await upsertUserChatKey(req.userId,cleanPub,rawWrapped);
  res.json({
    publicKey:saved.publicKey,
    wrappedPrivateKey:saved.wrappedPrivateKey,
    fingerprint:await computeKeyFingerprint(saved.publicKey),
    updatedAt:saved.updatedAt,
    persisted:saved.persisted
  });
}));

app.get('/api/chat-keys/:roomType/:roomId',auth,asyncRoute(async(req,res)=>{
  const roomTypeCheck=z.enum(['project','invite','direct']).safeParse(req.params.roomType);
  const roomIdCheck=z.string().uuid().safeParse(req.params.roomId);
  if(!roomTypeCheck.success||!roomIdCheck.success){
    return fail(res,400,'Invalid encrypted chat room identifier.');
  }
  const roomType=roomTypeCheck.data;
  const roomId=roomIdCheck.data;
  const access=await getChatRoomAccess(roomType,roomId,req.userId);
  if(access.error)return fail(res,access.error,access.message);

  const activeIds=access.activeParticipantIds;
  const [profs,pubMap,roomKeysResult]=await Promise.all([
    publicProfiles(activeIds,req.userId),
    loadUserChatKeys(activeIds),
    loadRoomKeys(roomType,roomId)
  ]);
  const nameById=new Map(profs.map(p=>[p.id,p.username]));
  const participants=await Promise.all(activeIds.map(async uid=>{
    const keyEntry=pubMap.get(uid);
    const pub=keyEntry?.publicKey||null;
    return {
      userId:uid,
      username:nameById.get(uid)||'Member',
      publicKey:pub,
      fingerprint:pub?await computeKeyFingerprint(pub):''
    };
  }));

  const activeSet=new Set(activeIds);
  const allRows=roomKeysResult.rows||[];
  const myKeys=allRows
    .filter(r=>r.recipient_id===req.userId)
    .map(r=>({
      keyVersion:Number(r.key_version),
      senderId:r.sender_id,
      senderPublicKey:r.sender_public_key,
      iv:r.iv,
      wrappedKey:r.wrapped_key,
      createdAt:r.created_at
    }));

  const participantKeyVersions={};
  let highestKeyVersion=0;
  for(const uid of activeIds)participantKeyVersions[uid]=[];
  for(const row of allRows){
    const kv=Number(row.key_version||1);
    if(kv>highestKeyVersion)highestKeyVersion=kv;
    if(activeSet.has(row.recipient_id)){
      participantKeyVersions[row.recipient_id].push(kv);
    }
  }
  const minRequiredKeyVersion=Math.max(1,memoryRoomMinKeyVersion.get(`${roomType}:${roomId}`)||1);
  res.json({
    roomType,
    roomId,
    myKeys,
    participants,
    participantKeyVersions,
    highestKeyVersion,
    minRequiredKeyVersion,
    persisted:roomKeysResult.persisted
  });
}));

app.post('/api/chat-keys/:roomType/:roomId/share',auth,asyncRoute(async(req,res)=>{
  const roomTypeCheck=z.enum(['project','invite','direct']).safeParse(req.params.roomType);
  const roomIdCheck=z.string().uuid().safeParse(req.params.roomId);
  if(!roomTypeCheck.success||!roomIdCheck.success){
    return fail(res,400,'Invalid encrypted chat room identifier.');
  }
  const roomType=roomTypeCheck.data;
  const roomId=roomIdCheck.data;
  const access=await getChatRoomAccess(roomType,roomId,req.userId);
  if(access.error)return fail(res,access.error,access.message);
  if(roomType==='invite'&&(access.invite?.status==='passed'||access.invite?.status==='expired')){
    return fail(res,409,'This invitation is closed.');
  }

  const parsed=z.object({
    entries:z.array(z.object({
      recipientId:z.string().uuid(),
      keyVersion:z.number().int().min(1).max(1000000),
      senderPublicKey:z.any(),
      iv:z.string().min(12).max(128),
      wrappedKey:z.string().min(16).max(512)
    })).min(1).max(100)
  }).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Invalid wrapped room key entries.');

  const activeSet=new Set(access.activeParticipantIds);
  const cleanEntries=[];
  for(const entry of parsed.data.entries){
    if(!activeSet.has(entry.recipientId)){
      return fail(res,403,'Room keys can only be shared with active conversation participants.');
    }
    if(!isValidPublicKeyJwk(entry.senderPublicKey)){
      return fail(res,400,'Invalid sender public key.');
    }
    cleanEntries.push({
      recipientId:entry.recipientId,
      keyVersion:entry.keyVersion,
      senderId:req.userId,
      senderPublicKey:sanitizePublicKeyJwk(entry.senderPublicKey),
      iv:entry.iv,
      wrappedKey:entry.wrappedKey
    });
  }
  const result=await saveRoomKeys(roomType,roomId,cleanEntries);
  res.status(201).json({ok:true,count:cleanEntries.length,persisted:result.persisted});
}));

app.get('/api/invites/:id/messages',auth,asyncRoute(async(req,res)=>{
  const inviteId=z.string().uuid().safeParse(req.params.id);
  if(!inviteId.success)return fail(res,400,'Invalid invite ID.');
  const access=await getChatRoomAccess('invite',inviteId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);

  const limitRaw=Number(req.query.limit||120);
  const limit=Number.isFinite(limitRaw)?Math.max(1,Math.min(200,Math.floor(limitRaw))):120;
  const afterRaw=typeof req.query.after==='string'?req.query.after.trim():'';
  const afterValid=afterRaw&&!Number.isNaN(Date.parse(afterRaw))?new Date(afterRaw).toISOString():null;

  let query=supabase
    .from('invite_messages')
    .select('id,invite_id,sender_id,body,kind,created_at')
    .eq('invite_id',inviteId.data)
    .order('created_at',{ascending:true})
    .limit(limit);
  if(afterValid)query=query.gt('created_at',afterValid);

  const {data,error}=await query;
  if(error){
    if(isMissingTableError(error)){
      const rows=(memoryInviteMessages.get(inviteId.data)||[])
        .filter(m=>!afterValid||m.created_at>afterValid)
        .slice(-limit);
      const formatted=await formatInviteMessages(rows,req.userId);
      return res.json({messages:formatted,persisted:false,inviteStatus:access.invite.status});
    }
    throw error;
  }
  const formatted=await formatInviteMessages(data||[],req.userId);
  res.json({messages:formatted,persisted:true,inviteStatus:access.invite.status});
}));

app.post('/api/invites/:id/messages',auth,rateLimit('invite-chat',45,60*1000),asyncRoute(async(req,res)=>{
  const inviteId=z.string().uuid().safeParse(req.params.id);
  if(!inviteId.success)return fail(res,400,'Invalid invite ID.');
  const parsed=z.object({body:z.string().trim().min(1,'Write a message first.').max(MAX_E2EE_ENVELOPE_CHARS,'Message envelope too large.')}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,parsed.error.issues[0]?.message||'Write a message first.');
  if(!isValidE2EEEnvelope(parsed.data.body)){
    return fail(res,400,'Messages must be end-to-end encrypted.');
  }

  const access=await getChatRoomAccess('invite',inviteId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);
  if(access.invite.status==='passed'||access.invite.status==='expired'){
    return fail(res,409,'This invitation is closed.');
  }
  if(access.invite.status==='pending'){
    await supabase
      .from('invites')
      .update({status:'chat_only',responded_at:new Date().toISOString()})
      .eq('id',inviteId.data)
      .eq('status','pending');
  }

  const {data,error}=await supabase
    .from('invite_messages')
    .insert({invite_id:inviteId.data,sender_id:req.userId,body:parsed.data.body,kind:'message'})
    .select('id,invite_id,sender_id,body,kind,created_at')
    .single();
  if(error){
    if(isMissingTableError(error)){
      const {data:prof}=await supabase.from('profiles').select('username').eq('id',req.userId).maybeSingle();
      const entry=pushMemoryInviteMessage(inviteId.data,{
        id:crypto.randomUUID(),
        invite_id:inviteId.data,
        sender_id:req.userId,
        senderName:prof?.username||'Member',
        body:parsed.data.body,
        kind:'message',
        created_at:new Date().toISOString()
      });
      const [formatted]=await formatInviteMessages([entry],req.userId);
      return res.status(201).json({message:formatted,persisted:false});
    }
    throw error;
  }
  const [formatted]=await formatInviteMessages([data],req.userId);
  res.status(201).json({message:formatted,persisted:true});
}));

app.get('/api/projects/:id/messages',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const access=await requireProjectChatMember(projectId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);
  const limitRaw=Number(req.query.limit||120);
  const limit=Number.isFinite(limitRaw)?Math.max(1,Math.min(200,Math.floor(limitRaw))):120;
  const afterRaw=typeof req.query.after==='string'?req.query.after.trim():'';
  const afterValid=afterRaw&&!Number.isNaN(Date.parse(afterRaw))?new Date(afterRaw).toISOString():null;

  let query=supabase
    .from('project_messages')
    .select('id,project_id,sender_id,body,kind,created_at')
    .eq('project_id',projectId.data)
    .order('created_at',{ascending:true})
    .limit(limit);
  if(afterValid)query=query.gt('created_at',afterValid);

  const {data,error}=await query;
  if(error){
    if(isMissingTableError(error)){
      const rows=(memoryProjectMessages.get(projectId.data)||[])
        .filter(m=>!afterValid||m.created_at>afterValid)
        .slice(-limit);
      const formatted=await formatProjectMessages(rows,req.userId);
      return res.json({messages:formatted,persisted:false,projectStatus:access.project.status});
    }
    throw error;
  }
  const formatted=await formatProjectMessages(data||[],req.userId);
  res.json({messages:formatted,persisted:true,projectStatus:access.project.status});
}));

app.post('/api/projects/:id/messages',auth,rateLimit('project-chat',45,60*1000),asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({body:z.string().trim().min(1,'Write a message first.').max(MAX_E2EE_ENVELOPE_CHARS,'Message envelope too large.')}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,parsed.error.issues[0]?.message||'Write a message first.');
  if(!isValidE2EEEnvelope(parsed.data.body)){
    return fail(res,400,'Messages must be end-to-end encrypted.');
  }
  const access=await requireProjectChatMember(projectId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);

  const {data,error}=await supabase
    .from('project_messages')
    .insert({project_id:projectId.data,sender_id:req.userId,body:parsed.data.body,kind:'message'})
    .select('id,project_id,sender_id,body,kind,created_at')
    .single();
  if(error){
    if(isMissingTableError(error)){
      const {data:prof}=await supabase.from('profiles').select('username').eq('id',req.userId).maybeSingle();
      const entry=pushMemoryProjectMessage(projectId.data,{
        id:crypto.randomUUID(),
        project_id:projectId.data,
        sender_id:req.userId,
        senderName:prof?.username||'Member',
        body:parsed.data.body,
        kind:'message',
        created_at:new Date().toISOString()
      });
      const [formatted]=await formatProjectMessages([entry],req.userId);
      return res.status(201).json({message:formatted,persisted:false});
    }
    throw error;
  }
  const [formatted]=await formatProjectMessages([data],req.userId);
  res.status(201).json({message:formatted,persisted:true});
}));

function tieBreak(a,b){
  const an=(a.completed_projects||0)<3,bn=(b.completed_projects||0)<3;
  if(an!==bn)return an?-1:1;
  if(an&&bn)return (a.completed_projects||0)-(b.completed_projects||0)||Math.random()-.5;
  return Number(b.rating)-Number(a.rating)||(b.completed_projects||0)-(a.completed_projects||0)||Math.random()-.5;
}

app.post('/api/projects/:id/resolve-join-vote',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const {data:members,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId.data)
    .is('left_at',null);
  if(me)throw me;
  if(!members?.some(m=>m.profile_id===req.userId))return fail(res,403,'Only current project members can resolve votes.');
  const {data:requests,error}=await supabase
    .from('join_requests')
    .select('id,candidate_id,candidate:profiles(id,username,rating,completed_projects),votes:join_votes(voter_id,approve)')
    .eq('project_id',projectId.data)
    .eq('status','voting');
  if(error)throw error;
  if(!requests?.length)return fail(res,404,'No candidates are waiting.');
  const memberIds=members.map(m=>m.profile_id);
  if(requests.some(r=>memberIds.some(id=>!r.votes.some(v=>v.voter_id===id))))return fail(res,409,'Every current member needs to vote on each waiting candidate.');
  const ranked=requests.map(r=>({...r,yes:r.votes.filter(v=>v.approve).length,c:r.candidate}));
  ranked.sort((a,b)=>b.yes-a.yes||tieBreak(a.c,b.c));
  const winner=ranked[0];
  if(winner.yes<=members.length/2)return fail(res,409,'No candidate has majority approval yet.');
  for(const r of ranked.slice(1)){
    await supabase.from('join_requests').update({status:'not_selected'}).eq('id',r.id);
  }
  const result=await evaluateJoinRequestVote(projectId.data,winner.id,req.userId);
  res.json({
    ...result,
    ...(result.candidate?{candidate:redactProfileForViewer(result.candidate,req.userId)}:{}),
    ...(result.selected?{selected:redactProfileForViewer(result.selected,req.userId)}:{}),
    ...(result.team?{team:redactTeamForViewer(result.team,req.userId)}:{})
  });
}));

app.post('/api/projects/:id/leave',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const {data:member,error}=await supabase
    .from('project_members')
    .select('profile_id,left_at')
    .eq('project_id',projectId.data)
    .eq('profile_id',req.userId)
    .maybeSingle();
  if(error)throw error;
  if(!member||member.left_at)return fail(res,404,'Active project membership not found.');

  const leftAt=await markMemberLeft(projectId.data,req.userId,'left');
  await Promise.all([
    removeMemberCloseVote(projectId.data,req.userId),
    cleanupKickVotesForDepartedMember(projectId.data,req.userId),
    bumpProjectChatKeyEpoch(projectId.data)
  ]);

  const {data:leaver}=await supabase.from('profiles').select('username').eq('id',req.userId).maybeSingle();
  const {data:stillIn}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId.data)
    .is('left_at',null);
  if(stillIn?.length){
    await syncTeamSnapshot(projectId.data).catch(()=>{});
    await postProjectSystemMessage(projectId.data,`${leaver?.username||'A member'} left the team. Team roles updated.`);
  }

  const reconciled=await reconcileGovernanceAfterDeparture(projectId.data);
  await refreshRating(req.userId).catch(()=>{});
  const [historyItem]=await buildProjectHistoryForUser(req.userId,[projectId.data]).catch(()=>[]);
  res.json({
    status:reconciled.status,
    closed:reconciled.closed,
    leftAt,
    ratingsOpen:true,
    project:historyItem||null
  });
}));

async function handleFinishVote(req,res){
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const rawMode=req.body?.mode??req.body?.status;
  const parsed=z.enum(['completed','dissolved','cancel']).safeParse(rawMode);
  if(!parsed.success)return fail(res,400,'Choose completed, dissolved, or cancel.');

  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);

  const {data:members,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId.data)
    .is('left_at',null);
  if(me)throw me;
  const activeIds=(members||[]).map(m=>m.profile_id);

  const prevVotes=await getCloseVotesMap(projectId.data);
  const prevMine=prevVotes[req.userId]||null;
  await setCloseVote(projectId.data,req.userId,parsed.data);
  const nextVotes=await getCloseVotesMap(projectId.data);
  const closeVote=evaluateCloseVotes(nextVotes,activeIds);

  const {data:voterProf}=await supabase.from('profiles').select('username').eq('id',req.userId).maybeSingle();
  const voterName=voterProf?.username||'A teammate';

  if(closeVote.closedMode){
    const closed=await finalizeProjectClosure(projectId.data,closeVote.closedMode);
    const [historyItem]=await buildProjectHistoryForUser(req.userId,[projectId.data]).catch(()=>[]);
    return res.json({
      closed:true,
      status:closed.status,
      completedAt:closed.completedAt,
      closeVote,
      ratingsOpen:true,
      project:historyItem||null
    });
  }

  if(parsed.data==='cancel'&&prevMine){
    await postProjectSystemMessage(projectId.data,`${voterName} withdrew their vote to ${prevMine==='completed'?'finish':'dissolve'} the project.`);
  }else if(parsed.data!=='cancel'&&prevMine!==parsed.data){
    const count=parsed.data==='completed'?closeVote.completedCount:closeVote.dissolvedCount;
    await postProjectSystemMessage(
      projectId.data,
      `${voterName} voted to ${parsed.data==='completed'?'finish the project':'dissolve the group'} (${count}/${closeVote.total} unanimous votes needed).`
    );
  }

  res.json({
    closed:false,
    status:'active',
    closeVote,
    ratingsOpen:false
  });
}

app.post('/api/projects/:id/finish-vote',auth,asyncRoute(handleFinishVote));
app.post('/api/projects/:id/finish',auth,asyncRoute(handleFinishVote));

app.post('/api/projects/:id/kick-votes',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({
    targetId:z.string().uuid(),
    reason:z.string().trim().max(300).optional().default('')
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'Choose a valid team member and keep the reason under 300 characters.');
  if(parsed.data.targetId===req.userId)return fail(res,400,'You cannot start a removal vote against yourself. Use Leave project instead.');

  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);

  const {data:members,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId.data)
    .is('left_at',null);
  if(me)throw me;
  const activeIds=(members||[]).map(m=>m.profile_id);
  if(!activeIds.includes(parsed.data.targetId)){
    return fail(res,404,'That person is not currently an active member of this team.');
  }

  const threshold=kickVoteThreshold(activeIds.length);
  if(!threshold.possible){
    return fail(
      res,
      409,
      'A 3/5 majority removal vote requires at least 3 active team members. On a smaller team, you can leave anytime or vote to dissolve.'
    );
  }

  const openProposals=await listActiveKickProposals(projectId.data);
  if(openProposals.some(p=>p.target_id===parsed.data.targetId)){
    return fail(res,409,'A removal vote for that member is already in progress.');
  }

  const created=await insertKickProposal(projectId.data,parsed.data.targetId,req.userId,parsed.data.reason);
  const [profs]=await Promise.all([publicProfiles([req.userId,parsed.data.targetId],req.userId)]);
  const byId=new Map(profs.map(p=>[p.id,p]));
  const initName=byId.get(req.userId)?.username||'A teammate';
  const targetName=byId.get(parsed.data.targetId)?.username||'a member';
  await postProjectSystemMessage(
    projectId.data,
    `${initName} started a 3/5 majority vote to remove ${targetName} (1/${threshold.needed} yes votes).`
  );

  const enrichedList=await enrichKickProposals(projectId.data,activeIds,req.userId);
  const proposal=enrichedList.find(p=>p.id===created.id)||null;
  res.status(201).json({
    outcome:'pending',
    proposal,
    tally:proposal?.tally||evaluateKickTally(created.votesMap,activeIds,parsed.data.targetId)
  });
}));

app.post('/api/projects/:id/kick-votes/:proposalId/vote',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  const proposalId=z.string().uuid().safeParse(req.params.proposalId);
  if(!projectId.success||!proposalId.success)return fail(res,400,'Invalid vote ID.');
  const parsed=z.object({approve:z.boolean()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'Choose yes or no.');

  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);

  const openProposals=await listActiveKickProposals(projectId.data);
  const proposal=openProposals.find(p=>p.id===proposalId.data);
  if(!proposal)return fail(res,404,'Active removal vote not found.');
  if(proposal.target_id===req.userId){
    return fail(res,403,'You cannot vote on a removal proposal about yourself.');
  }

  const {data:members,error:me}=await supabase
    .from('project_members')
    .select('profile_id')
    .eq('project_id',projectId.data)
    .is('left_at',null);
  if(me)throw me;
  const activeIds=(members||[]).map(m=>m.profile_id);
  if(!activeIds.includes(proposal.target_id)){
    await resolveKickProposalStatus(projectId.data,proposal.id,'cancelled');
    return fail(res,409,'That member has already left the team.');
  }

  await saveKickVote(projectId.data,proposal.id,req.userId,parsed.data.approve);
  const refreshed=(await listActiveKickProposals(projectId.data)).find(p=>p.id===proposal.id);
  const tally=evaluateKickTally(refreshed?.votesMap||{...proposal.votesMap,[req.userId]:parsed.data.approve},activeIds,proposal.target_id);
  const [targetProf]=await publicProfiles([proposal.target_id],req.userId);
  const targetName=targetProf?.username||'Member';

  if(tally.outcome==='passed'){
    await resolveKickProposalStatus(projectId.data,proposal.id,'passed');
    await markMemberLeft(projectId.data,proposal.target_id,'kicked');
    await Promise.all([
      removeMemberCloseVote(projectId.data,proposal.target_id),
      cleanupKickVotesForDepartedMember(projectId.data,proposal.target_id),
      bumpProjectChatKeyEpoch(projectId.data)
    ]);
    await postProjectSystemMessage(
      projectId.data,
      `${targetName} was removed from the team by a 3/5 majority vote (${tally.yes}/${tally.total} yes, ${tally.percent}%). Team roles updated.`
    );
    const updatedTeam=await syncTeamSnapshot(projectId.data,req.userId).catch(()=>null);
    await refreshRating(proposal.target_id).catch(()=>{});
    const reconciled=await reconcileGovernanceAfterDeparture(projectId.data);
    return res.json({
      ok:true,
      outcome:'passed',
      kicked:targetProf?redactProfileForViewer(targetProf,req.userId):{id:proposal.target_id,username:targetName,avatar_url:null,rating:null,isNewcomer:true,ratingVisible:false,skills:[]},
      team:redactTeamForViewer(updatedTeam,req.userId),
      closed:reconciled.closed,
      status:reconciled.status,
      tally
    });
  }

  if(tally.outcome==='rejected'){
    await resolveKickProposalStatus(projectId.data,proposal.id,'rejected');
    await postProjectSystemMessage(
      projectId.data,
      `Removal vote for ${targetName} closed (${tally.yes}/${tally.total} yes — did not reach ${tally.needed}/${tally.total} 3/5 majority).`
    );
    return res.json({
      ok:true,
      outcome:'rejected',
      target:targetProf?redactProfileForViewer(targetProf,req.userId):{id:proposal.target_id,username:targetName,avatar_url:null,rating:null,isNewcomer:true,ratingVisible:false,skills:[]},
      tally
    });
  }

  if(tally.outcome==='impossible'){
    await resolveKickProposalStatus(projectId.data,proposal.id,'cancelled');
    return res.json({ok:true,outcome:'cancelled',tally});
  }

  res.json({ok:true,outcome:'pending',tally});
}));

app.delete('/api/projects/:id/kick-votes/:proposalId',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  const proposalId=z.string().uuid().safeParse(req.params.proposalId);
  if(!projectId.success||!proposalId.success)return fail(res,400,'Invalid proposal ID.');
  const access=await requireActiveProjectMember(projectId.data,req.userId,{requireActiveProject:true});
  if(access.error)return fail(res,access.error,access.message);
  const openProposals=await listActiveKickProposals(projectId.data);
  const proposal=openProposals.find(p=>p.id===proposalId.data);
  if(!proposal)return fail(res,404,'Active removal vote not found.');
  if(proposal.initiated_by!==req.userId){
    return fail(res,403,'Only the member who started this removal vote can cancel it.');
  }
  await resolveKickProposalStatus(projectId.data,proposal.id,'cancelled');
  const [targetProf,initProf]=await publicProfiles([proposal.target_id,req.userId],req.userId);
  await postProjectSystemMessage(
    projectId.data,
    `${initProf?.username||'A teammate'} cancelled the removal vote for ${targetProf?.username||'a member'}.`
  );
  res.json({ok:true,id:proposal.id});
}));

// --- Blocking routes ---
app.get('/api/blocks',auth,asyncRoute(async(req,res)=>{
  const rel=await loadBlockRelations(req.userId);
  const blockedIds=[...rel.iBlocked];
  const profs=blockedIds.length?await publicProfiles(blockedIds):[];
  const byId=new Map(profs.map(p=>[p.id,redactProfileForViewer(p,req.userId)]));
  const createdMap=new Map(rel.iBlockedRows.map(r=>[r.blockedId,r.createdAt]));
  const blockedUsers=blockedIds
    .map(id=>{
      const p=byId.get(id);
      if(!p)return {id,username:'Member',isNewcomer:true,ratingVisible:false,rating:null,completedProjects:0,skills:[],blockedAt:createdMap.get(id)||null};
      return {...p,blockedAt:createdMap.get(id)||null};
    })
    .sort((a,b)=>new Date(b.blockedAt||0).getTime()-new Date(a.blockedAt||0).getTime());
  res.json({blockedIds,blockedUsers});
}));

app.post('/api/blocks',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({blockedId:z.string().uuid()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'Choose a valid user to block.');
  if(parsed.data.blockedId===req.userId)return fail(res,400,'You cannot block yourself.');
  const target=await getProfile(parsed.data.blockedId,req.userId);
  if(!target)return fail(res,404,'User not found.');
  await addUserBlock(req.userId,parsed.data.blockedId);
  res.status(201).json({
    ok:true,
    blockedId:parsed.data.blockedId,
    blockedUser:redactProfileForViewer(target,req.userId)
  });
}));

app.delete('/api/blocks/:blockedId',auth,asyncRoute(async(req,res)=>{
  const idCheck=z.string().uuid().safeParse(req.params.blockedId);
  if(!idCheck.success)return fail(res,400,'Invalid user ID.');
  await removeUserBlock(req.userId,idCheck.data);
  res.json({ok:true,blockedId:idCheck.data});
}));

// --- Past teammates & 1-on-1 direct E2EE chat routes ---
app.get('/api/past-teammates',auth,asyncRoute(async(req,res)=>{
  const [workedMap,blocks,convs]=await Promise.all([
    getWorkedTogetherMap(req.userId),
    loadBlockRelations(req.userId),
    listDirectConversationsForUser(req.userId).catch(()=>[])
  ]);
  const convByPartner=new Map();
  for(const c of convs){
    const pid=c.user_a===req.userId?c.user_b:c.user_a;
    convByPartner.set(pid,c.id);
  }
  const partnerIds=[...workedMap.keys()].filter(pid=>!blocks.eitherBlocked.has(pid));
  const [profs,activeRows]=await Promise.all([
    partnerIds.length?publicProfiles(partnerIds,req.userId):[],
    partnerIds.length
      ? supabase.from('project_members').select('profile_id,projects!inner(status)').in('profile_id',partnerIds).is('left_at',null).eq('projects.status','active')
      : {data:[]}
  ]);
  const busySet=new Set((activeRows.data||[]).map(r=>r.profile_id));
  const byId=new Map(profs.map(p=>[p.id,redactProfileForViewer(p,req.userId)]));
  const teammates=partnerIds
    .map(pid=>{
      const profile=byId.get(pid);
      if(!profile)return null;
      const sharedProjects=(workedMap.get(pid)?.sharedProjects||[]).sort(
        (a,b)=>new Date(b.completedAt||b.createdAt||0).getTime()-new Date(a.completedAt||b.createdAt||0).getTime()
      );
      return {
        ...profile,
        busyOnProject:busySet.has(pid),
        sharedProjects,
        directConversationId:convByPartner.get(pid)||null
      };
    })
    .filter(Boolean)
    .sort((a,b)=>a.username.localeCompare(b.username));
  res.json({teammates});
}));

app.get('/api/direct-chats',auth,asyncRoute(async(req,res)=>{
  const [convs,blocks,workedMap]=await Promise.all([
    listDirectConversationsForUser(req.userId),
    loadBlockRelations(req.userId),
    getWorkedTogetherMap(req.userId)
  ]);
  const visible=convs.filter(c=>{
    const partnerId=c.user_a===req.userId?c.user_b:c.user_a;
    return !blocks.eitherBlocked.has(partnerId);
  });
  const partnerIds=visible.map(c=>c.user_a===req.userId?c.user_b:c.user_a);
  const profs=partnerIds.length?await publicProfiles(partnerIds,req.userId):[];
  const byId=new Map(profs.map(p=>[p.id,redactProfileForViewer(p,req.userId)]));
  res.json({
    conversations:visible.map(c=>{
      const partnerId=c.user_a===req.userId?c.user_b:c.user_a;
      return {
        id:c.id,
        partnerId,
        partner:byId.get(partnerId)||{id:partnerId,username:'Member',isNewcomer:true,ratingVisible:false,rating:null,completedProjects:0,skills:[]},
        sharedProjects:workedMap.get(partnerId)?.sharedProjects||[],
        createdAt:c.created_at
      };
    })
  });
}));

app.post('/api/direct-chats',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({partnerId:z.string().uuid()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'Choose a valid teammate to chat with.');
  const partnerId=parsed.data.partnerId;
  if(partnerId===req.userId)return fail(res,400,'Choose another member.');
  if(await isBlockedBetween(req.userId,partnerId)){
    return fail(res,403,'Chat is unavailable because one of you has blocked the other.');
  }
  const workedMap=await getWorkedTogetherMap(req.userId);
  const shared=workedMap.get(partnerId)?.sharedProjects||[];
  if(!shared.length){
    return fail(res,403,'Direct teammate chat is available for people you have worked with on a project.');
  }
  const [{conversation,persisted},[partnerProf]]=await Promise.all([
    getOrCreateDirectConversation(req.userId,partnerId),
    publicProfiles([partnerId],req.userId)
  ]);
  res.status(201).json({
    id:conversation.id,
    partnerId,
    partner:partnerProf?redactProfileForViewer(partnerProf,req.userId):{id:partnerId,username:'Member',isNewcomer:true,ratingVisible:false,rating:null,completedProjects:0,skills:[]},
    sharedProjects:shared,
    createdAt:conversation.created_at,
    persisted
  });
}));

app.get('/api/direct-chats/:id/messages',auth,asyncRoute(async(req,res)=>{
  const convId=z.string().uuid().safeParse(req.params.id);
  if(!convId.success)return fail(res,400,'Invalid conversation ID.');
  const access=await loadDirectConversationForUser(convId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);

  const limitRaw=Number(req.query.limit||120);
  const limit=Number.isFinite(limitRaw)?Math.max(1,Math.min(200,Math.floor(limitRaw))):120;
  const afterRaw=typeof req.query.after==='string'?req.query.after.trim():'';
  const afterValid=afterRaw&&!Number.isNaN(Date.parse(afterRaw))?new Date(afterRaw).toISOString():null;

  let query=supabase
    .from('direct_messages')
    .select('id,conversation_id,sender_id,body,kind,created_at')
    .eq('conversation_id',convId.data)
    .order('created_at',{ascending:true})
    .limit(limit);
  if(afterValid)query=query.gt('created_at',afterValid);

  const {data,error}=await query;
  if(error){
    if(isMissingTableError(error)){
      const rows=(memoryDirectMessages.get(convId.data)||[])
        .filter(m=>!afterValid||m.created_at>afterValid)
        .slice(-limit);
      const formatted=await formatDirectMessages(rows,req.userId);
      return res.json({messages:formatted,persisted:false});
    }
    throw error;
  }
  const formatted=await formatDirectMessages(data||[],req.userId);
  res.json({messages:formatted,persisted:true});
}));

app.post('/api/direct-chats/:id/messages',auth,rateLimit('direct-chat',45,60*1000),asyncRoute(async(req,res)=>{
  const convId=z.string().uuid().safeParse(req.params.id);
  if(!convId.success)return fail(res,400,'Invalid conversation ID.');
  const parsed=z.object({body:z.string().trim().min(1,'Write a message first.').max(MAX_E2EE_ENVELOPE_CHARS,'Message envelope too large.')}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,parsed.error.issues[0]?.message||'Write a message first.');
  if(!isValidE2EEEnvelope(parsed.data.body)){
    return fail(res,400,'Messages must be end-to-end encrypted.');
  }
  const access=await loadDirectConversationForUser(convId.data,req.userId);
  if(access.error)return fail(res,access.error,access.message);

  const {data,error}=await supabase
    .from('direct_messages')
    .insert({conversation_id:convId.data,sender_id:req.userId,body:parsed.data.body,kind:'message'})
    .select('id,conversation_id,sender_id,body,kind,created_at')
    .single();
  if(error){
    if(isMissingTableError(error)){
      const {data:prof}=await supabase.from('profiles').select('username').eq('id',req.userId).maybeSingle();
      const entry=pushMemoryDirectMessage(convId.data,{
        id:crypto.randomUUID(),
        conversation_id:convId.data,
        sender_id:req.userId,
        senderName:prof?.username||'Member',
        body:parsed.data.body,
        kind:'message',
        created_at:new Date().toISOString()
      });
      const [formatted]=await formatDirectMessages([entry],req.userId);
      return res.status(201).json({message:formatted,persisted:false});
    }
    throw error;
  }
  const [formatted]=await formatDirectMessages([data],req.userId);
  res.status(201).json({message:formatted,persisted:true});
}));

app.post('/api/projects/continue-with-people',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({
    name:z.string().trim().min(1,'Enter a project name.').max(120).default('Next project'),
    idea:z.string().trim().max(500).default(''),
    memberIds:z.array(z.string().uuid()).min(1,'Select at least one past teammate.').max(15)
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,parsed.error.issues[0]?.message||'Check the project name, idea, and selected teammates.');
  if(await currentProject(req.userId))return fail(res,409,'Finish or leave your current active project first.');

  const [workedMap,blocks]=await Promise.all([
    getWorkedTogetherMap(req.userId),
    loadBlockRelations(req.userId)
  ]);
  const selectedIds=[...new Set(parsed.data.memberIds.filter(id=>id&&id!==req.userId))];
  if(!selectedIds.length)return fail(res,400,'Select at least one past teammate.');

  const carryIds=[];
  const busyNames=[];
  for(const pid of selectedIds){
    if(!workedMap.has(pid)){
      return fail(res,403,'You can only continue directly with people you have worked with on a past project.');
    }
    if(blocks.eitherBlocked.has(pid)){
      return fail(res,403,'Cannot start a team with a blocked user.');
    }
    if(await currentProject(pid)){
      const [p]=await publicProfiles([pid],req.userId);
      busyNames.push(p?.username||'a teammate');
    }else{
      carryIds.push(pid);
    }
  }
  if(!carryIds.length){
    return fail(res,409,`${busyNames.join(', ')} ${busyNames.length===1?'is':'are'} currently on another active project.`);
  }

  const allIds=[req.userId,...carryIds];
  const {data:next,error:e}=await supabase
    .from('projects')
    .insert({name:parsed.data.name,idea:parsed.data.idea,created_by:req.userId})
    .select()
    .single();
  if(e)throw e;
  await supabase.from('project_members').insert(allIds.map(pid=>({project_id:next.id,profile_id:pid})));
  const synced=(await syncTeamSnapshot(next.id,req.userId).catch(()=>null))||next;
  const names=(synced.members||[]).map(m=>m.username).filter(Boolean);
  await postProjectSystemMessage(
    next.id,
    names.length?`${names.join(', ')} started a new project together!`:'New project started.'
  );
  res.status(201).json(synced.members?redactTeamForViewer(synced,req.userId):next);
}));

app.post('/api/projects/:id/continue',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({
    name:z.string().trim().min(1).max(120).default('Next project'),
    idea:z.string().trim().max(500).default(''),
    memberIds:z.array(z.string().uuid()).max(20).optional()
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'Check the project name and idea fields.');
  if(await currentProject(req.userId))return fail(res,409,'Finish or leave your current active project first.');
  const {data:old,error}=await supabase
    .from('projects')
    .select('id,name,idea,status')
    .eq('id',projectId.data)
    .in('status',['completed','dissolved'])
    .maybeSingle();
  if(error)throw error;
  if(!old)return fail(res,404,'Completed or dissolved project not found.');

  const memberRows=await loadProjectMemberRows([projectId.data]);
  const myRow=memberRows.find(r=>r.profile_id===req.userId);
  if(!myRow||myRow.left_reason==='kicked'){
    return fail(res,403,'Only members who worked on this project can continue with the group.');
  }

  const blocks=await loadBlockRelations(req.userId);
  const eligibleRows=memberRows.filter(
    r=>r.profile_id!==req.userId&&r.left_reason!=='kicked'&&!blocks.eitherBlocked.has(r.profile_id)
  );
  const requestedSet=Array.isArray(parsed.data.memberIds)&&parsed.data.memberIds.length
    ? new Set(parsed.data.memberIds)
    : null;
  const candidateIds=eligibleRows
    .map(r=>r.profile_id)
    .filter(pid=>!requestedSet||requestedSet.has(pid));

  const carryIds=[req.userId];
  for(const pid of candidateIds){
    if(!(await currentProject(pid))){
      carryIds.push(pid);
    }
  }
  if(carryIds.length<2){
    return fail(res,409,'None of the selected teammates from that project are currently available (they may be in an active project or blocked).');
  }

  const {data:next,error:e}=await supabase
    .from('projects')
    .insert({name:parsed.data.name,idea:parsed.data.idea,created_by:req.userId})
    .select()
    .single();
  if(e)throw e;
  await supabase.from('project_members').insert(carryIds.map(pid=>({project_id:next.id,profile_id:pid})));
  const synced=(await syncTeamSnapshot(next.id).catch(()=>null))||next;
  const names=(synced.members||[]).map(m=>m.username).filter(Boolean);
  await postProjectSystemMessage(
    next.id,
    names.length?`${names.join(', ')} continued together in a new project!`:'Continued project created.'
  );
  res.status(201).json(synced.members?redactTeamForViewer(synced,req.userId):next);
}));

app.post('/api/projects/:id/ratings',auth,asyncRoute(async(req,res)=>{
  const projectId=z.string().uuid().safeParse(req.params.id);
  if(!projectId.success)return fail(res,400,'Invalid project ID.');
  const parsed=z.object({ratedId:z.string().uuid(),score:z.number().int().min(1).max(5)}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Choose a rating from 1 to 5.');
  if(parsed.data.ratedId===req.userId)return fail(res,400,'You cannot rate yourself.');
  const {data:p}=await supabase
    .from('projects')
    .select('id,status,completed_at')
    .eq('id',projectId.data)
    .maybeSingle();
  if(!p)return fail(res,404,'Project not found.');
  const members=await loadProjectMemberRows([projectId.data]);
  const rater=members.find(m=>m.profile_id===req.userId);
  const rated=members.find(m=>m.profile_id===parsed.data.ratedId);
  if(!rater||!rated){
    return fail(res,403,'Only members of this project can rate each other.');
  }
  const projectClosed=p.status==='completed'||p.status==='dissolved';
  const raterLeft=rater.left_at!==null;
  const ratedLeft=rated.left_at!==null;
  if(!projectClosed&&!raterLeft&&!ratedLeft){
    return fail(res,403,'You can rate a teammate once the project closes or after either of you leaves the project.');
  }
  const overlap=computeTenureOverlap(rater,rated,projectClosed?p.completed_at:null);
  if(!overlap.overlaps){
    return fail(res,403,'You can only rate teammates whose time on this project overlapped with yours.');
  }
  const {error}=await supabase
    .from('project_ratings')
    .upsert({project_id:projectId.data,rater_id:req.userId,rated_id:parsed.data.ratedId,score:parsed.data.score},{onConflict:'project_id,rater_id,rated_id'});
  if(error)throw error;
  await refreshRating(parsed.data.ratedId);
  res.json({ok:true,overlap});
}));

app.post('/api/reports',auth,asyncRoute(async(req,res)=>{
  const parsed=z.object({reportedId:z.string().uuid(),reason:z.string().trim().min(10).max(500)}).safeParse(req.body);
  if(!parsed.success)return fail(res,400,'Add a short reason for your report.');
  if(parsed.data.reportedId===req.userId)return fail(res,400,'You cannot report your own profile.');
  const {error}=await supabase.from('reports').insert({reporter_id:req.userId,reported_id:parsed.data.reportedId,reason:parsed.data.reason});
  if(error)throw error;
  res.status(201).json({ok:true});
}));

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const clientDist=path.resolve(__dirname,'../client/dist');
app.use(express.static(clientDist));
app.get('*',(req,res,next)=>{
  if(req.path.startsWith('/api'))return next();
  res.sendFile(path.join(clientDist,'index.html'));
});

app.use((err,_req,res,_next)=>{
  if(isSupabaseFetchError(err)){
    const code=String(err?.cause?.code||err?.code||'FETCH_FAILED');
    console.warn(`Supabase request failed (${code}):`,err?.message||'fetch failed');
    return res.status(503).json({error:formatSupabaseUnavailableMessage(err)});
  }
  console.error(err?.message||'Unhandled server error');
  res.status(500).json({error:'Something went wrong. Please try again.'});
});

const port=Number(process.env.PORT||3000);
app.listen(port,'0.0.0.0',()=>console.log(`ProjectCrew listening on http://0.0.0.0:${port}`));
