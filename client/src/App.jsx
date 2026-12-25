import {useEffect,useId,useMemo,useRef,useState} from 'react';
import {api,setToken} from './api.js';
import {ROLE_CATEGORIES,ROLE_ENTRIES} from './roles.js';
import {computeTeamProfile,evaluateTeamMatch,compareTeamSuggestions} from './teamMatching.js';
import {
 classifyRatingTargets,
 kickVoteThreshold,
 evaluateKickTally,
 evaluateCloseVotes,
 formatOverlapDuration,
 MIN_RATED_PROJECTS_FOR_PUBLIC_RATING,
 getRatedProjectsCount,
 isRatingPublic,
 isNewcomerProfile
} from './projectGovernance.js';
import {
 generateIdentityKeypair,
 wrapPrivateKeyWithPassword,
 unwrapPrivateKeyWithPassword,
 computeKeyFingerprint,
 generateRoomKey,
 wrapRoomKeyForRecipient,
 unwrapRoomKeyFromEnvelope,
 encryptRoomMessage,
 decryptRoomMessage,
 parseE2EEEnvelope
} from './e2ee.js';

const WORKSPACE_VIEWS=new Set(['suggestions','teams','search','invites','project','messages','projects','profile','profileSetup']);
const VIEW_HASH_MAP={
 auth:'auth',
 profileSetup:'setup',
 suggestions:'suggestions',
 teams:'teams',
 search:'search',
 invites:'invites',
 project:'project',
 messages:'messages',
 projects:'projects',
 profile:'profile'
};
const HASH_VIEW_MAP=Object.fromEntries(Object.entries(VIEW_HASH_MAP).map(([v,h])=>[h,v]));

function parseHashView(){
 if(typeof window==='undefined')return null;
 const raw=(window.location.hash||'').replace(/^#\/?/,'').trim().toLowerCase();
 return HASH_VIEW_MAP[raw]||null;
}

const SKILL_LEVELS={
 1:'Beginner',
 2:'Basic',
 3:'Intermediate',
 4:'Advanced',
 5:'Expert'
};

const AVATAR_MAX_BYTES=2*1024*1024;
const AVATAR_ACCEPT_TYPES=['image/jpeg','image/png','image/webp'];
const AVATAR_VISIBILITY_OPTIONS=[
 {value:'public',label:'Open to All',hint:'Anyone on ProjectCrew can see your profile picture.'},
 {value:'team_only',label:'Only Team Members',hint:'Only people on your current active project team can see it.'},
 {value:'selected_people',label:'Only Selected People',hint:'Only the people you select below (and you) can see it.'}
];

const clampStars=(value,fallback)=>{
 const n=Math.round(Number(value));
 return Number.isFinite(n)&&n>=1&&n<=5?n:fallback;
};

const formatChatTime=iso=>{
 if(!iso)return '';
 const d=new Date(iso);
 if(Number.isNaN(d.getTime()))return '';
 const now=new Date();
 const sameDay=d.toDateString()===now.toDateString();
 return sameDay
  ? d.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})
  : d.toLocaleDateString([],{month:'short',day:'numeric'})+' · '+d.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
};

const formatTenureStamp=iso=>{
 if(!iso)return 'now';
 const d=new Date(iso);
 if(Number.isNaN(d.getTime()))return '';
 return d.toLocaleDateString([],{month:'short',day:'numeric'})+', '+d.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
};

const normalizeSkills=list=>Array.isArray(list)
 ? list
    .filter(x=>x&&x.role)
    .map(x=>({
     role:x.role,
     selfRating:x.selfRating===null||x.selfRating===undefined?null:clampStars(x.selfRating,3)
    }))
 : [];

const normalizeOwnSkills=list=>normalizeSkills(list).map(x=>({
 role:x.role,
 selfRating:clampStars(x.selfRating,3)
}));

const normalizeRequirements=list=>Array.isArray(list)
 ? list.filter(x=>x&&x.role).map(x=>({role:x.role,minRating:clampStars(x.minRating,1)}))
 : [];

const normalizeProhibited=list=>Array.isArray(list)
 ? [...new Set(list.map(x=>typeof x==='string'?x.trim():String(x?.role||'').trim()).filter(Boolean))]
 : [];

const normalizePerson=p=>p
 ? {
    ...p,
    avatar_url:p.avatar_url||null,
    avatar_visibility:['public','team_only','selected_people'].includes(p.avatar_visibility)?p.avatar_visibility:'public',
    allowedViewerIds:Array.isArray(p.allowedViewerIds)?p.allowedViewerIds:[],
    allowedViewers:Array.isArray(p.allowedViewers)?p.allowedViewers:[],
    skills:normalizeSkills(p.skills),
    requirements:normalizeRequirements(p.requirements),
    optionalRequirements:normalizeRequirements(p.optionalRequirements),
    prohibitedRoles:normalizeProhibited(p.prohibitedRoles)
   }
 : null;

const averageSkillRating=skills=>{
 const clean=normalizeSkills(skills).filter(s=>s.selfRating!==null);
 if(!clean.length)return null;
 const sum=clean.reduce((acc,s)=>acc+clampStars(s.selfRating,3),0);
 return Number((sum/clean.length).toFixed(2));
};

const SEED=[
 {id:'m1',username:'RileyK',about:'I make character and environment models for small games.',rating:4.0,completedProjects:2,ratedProjectsCount:2,skills:[{role:'3D Model Artist',selfRating:4}],requirements:[{role:'Programmer',minRating:3}],optionalRequirements:[{role:'Sound Designer',minRating:2}],prohibitedRoles:[]},
 {id:'m2',username:'AvaM',about:'Indie developer who enjoys cozy, story-rich games.',rating:4.8,completedProjects:5,ratedProjectsCount:5,skills:[{role:'Programmer',selfRating:5}],requirements:[{role:'2D Artist',minRating:3}],optionalRequirements:[{role:'Story Writer',minRating:2}],prohibitedRoles:['Producer']},
 {id:'m3',username:'NoahP',about:'Sound and music for interactive projects.',rating:3.0,completedProjects:0,ratedProjectsCount:0,skills:[{role:'Sound Designer',selfRating:3}],requirements:[{role:'Programmer',minRating:2}],optionalRequirements:[],prohibitedRoles:[]},
 {id:'m4',username:'MinaS',about:'I build 2D worlds and simple animations.',rating:4.9,completedProjects:8,ratedProjectsCount:8,skills:[{role:'2D Artist',selfRating:5},{role:'Animator',selfRating:4}],requirements:[{role:'Programmer',minRating:3}],optionalRequirements:[{role:'UI/UX Designer',minRating:2}],prohibitedRoles:[]},
 {id:'m5',username:'TheoB',about:'Game programmer, learning with every project.',rating:3.0,completedProjects:1,ratedProjectsCount:1,skills:[{role:'Programmer',selfRating:3}],requirements:[{role:'3D Model Artist',minRating:2}],optionalRequirements:[{role:'Animator',minRating:1}],prohibitedRoles:['Human Resources']},
 {id:'m6',username:'SanaV',about:'I create props and 3D environments.',rating:4.7,completedProjects:4,ratedProjectsCount:4,skills:[{role:'3D Model Artist',selfRating:4}],requirements:[{role:'Sound Designer',minRating:3}],optionalRequirements:[],prohibitedRoles:[]},
 {id:'m7',username:'LeeJ',about:'Happy to collaborate on community projects.',rating:4.4,completedProjects:3,ratedProjectsCount:3,skills:[{role:'UI/UX Designer',selfRating:4}],requirements:[{role:'Programmer',minRating:3}],optionalRequirements:[{role:'2D Artist',minRating:2}],prohibitedRoles:[]}
];

const seedInvites=[{
 id:'sample-invite',
 senderId:'m2',
 sender:'AvaM',
 recipientId:'demo-user',
 recipient:'JordanD',
 idea:'A short cozy puzzle game about a little forest library.',
 source:'suggestion',
 status:'pending',
 createdAt:new Date(Date.now()-1000*60*42).toISOString()
}];

const SEED_TEAMS=[
 {
  id:'team-lantern',
  name:'Lantern Valley Indie',
  idea:'A cozy 2D exploration game about restoring glowing forest lanterns with reactive audio.',
  status:'active',
  created_at:new Date(Date.now()-1000*60*60*18).toISOString(),
  members:[
   {id:'tm1',username:'DevonK',about:'Gameplay programmer focused on crisp controls and small vertical slices.',rating:4.7,completedProjects:4,ratedProjectsCount:4,skills:[{role:'Programmer',selfRating:5},{role:'Game Designer',selfRating:3}],requirements:[{role:'2D Artist',minRating:3},{role:'Sound Designer',minRating:3}],optionalRequirements:[{role:'Animator',minRating:2}],prohibitedRoles:['Producer']},
   {id:'tm2',username:'HanaR',about:'Sound designer crafting warm ambient loops and tactile foley.',rating:4.0,completedProjects:2,ratedProjectsCount:2,skills:[{role:'Sound Designer',selfRating:4}],requirements:[{role:'Programmer',minRating:3}],optionalRequirements:[{role:'Story Writer',minRating:2}],prohibitedRoles:['Web3 Developer']}
  ]
 },
 {
  id:'team-pixelforge',
  name:'PixelForge Collective',
  idea:'A short narrative adventure set inside a drifting clockwork train station.',
  status:'active',
  created_at:new Date(Date.now()-1000*60*60*40).toISOString(),
  members:[
   {id:'tm3',username:'ClaraV',about:'2D environment illustrator and UI generalist.',rating:4.9,completedProjects:6,ratedProjectsCount:6,skills:[{role:'2D Artist',selfRating:5},{role:'UI/UX Designer',selfRating:3}],requirements:[{role:'Programmer',minRating:3},{role:'Story Writer',minRating:3}],optionalRequirements:[{role:'Music Composer',minRating:2}],prohibitedRoles:['Human Resources']},
   {id:'tm4',username:'TariqN',about:'Branching dialogue writer and worldbuilder.',rating:4.0,completedProjects:1,ratedProjectsCount:1,skills:[{role:'Story Writer',selfRating:4}],requirements:[{role:'2D Artist',minRating:3}],optionalRequirements:[{role:'Sound Designer',minRating:2}],prohibitedRoles:['Sales Lead']}
  ]
 },
 {
  id:'team-tinydocs',
  name:'TinyDocs Web Studio',
  idea:'A fast, offline-first collaborative handbook app built for student project clubs.',
  status:'active',
  created_at:new Date(Date.now()-1000*60*60*72).toISOString(),
  members:[
   {id:'tm5',username:'ArjunM',about:'Backend & API engineer focused on clean schemas and snappy endpoints.',rating:4.6,completedProjects:5,ratedProjectsCount:5,skills:[{role:'Backend Developer',selfRating:4},{role:'Cloud Engineer',selfRating:4}],requirements:[{role:'Frontend Developer',minRating:3},{role:'Product Designer',minRating:3}],optionalRequirements:[{role:'QA Engineer',minRating:2}],prohibitedRoles:['Web3 Developer']},
   {id:'tm6',username:'ElenaS',about:'Product and UI/UX designer focused on clear typography and accessibility.',rating:4.0,completedProjects:2,ratedProjectsCount:2,skills:[{role:'Product Designer',selfRating:4},{role:'UI/UX Designer',selfRating:4}],requirements:[{role:'Backend Developer',minRating:3}],optionalRequirements:[{role:'Technical Writer',minRating:2}],prohibitedRoles:['Producer']}
  ]
 }
];

const INVITE_STATUS_LABELS={
 pending:'Pending',
 accepted:'Accepted',
 chat_only:'Chat first',
 passed:'Passed',
 expired:'Expired'
};

const INVITE_SOURCE_LABELS={
 suggestion:'Suggestion',
 search:'Open search',
 team:'Team invite'
};

const formatRelativeTime=iso=>{
 if(!iso)return '';
 const ts=new Date(iso).getTime();
 if(!Number.isFinite(ts))return '';
 const diffSec=Math.max(0,Math.floor((Date.now()-ts)/1000));
 if(diffSec<60)return 'Just now';
 const diffMin=Math.floor(diffSec/60);
 if(diffMin<60)return `${diffMin}m ago`;
 const diffHr=Math.floor(diffMin/60);
 if(diffHr<24)return `${diffHr}h ago`;
 const diffDay=Math.floor(diffHr/24);
 if(diffDay<7)return `${diffDay}d ago`;
 return new Date(ts).toLocaleDateString();
};

const roleFits=(need,skills)=>{
 const found=(skills||[]).find(s=>s.role.toLowerCase()===need.role.toLowerCase());
 return Boolean(found&&found.selfRating!==null&&clampStars(found.selfRating,3)>=clampStars(need.minRating,1));
};
const hasProhibited=(prohibitedRoles,skills)=>{
 if(!prohibitedRoles?.length||!skills?.length)return false;
 const blocked=new Set(prohibitedRoles.map(r=>String(r||'').trim().toLowerCase()).filter(Boolean));
 return skills.some(s=>blocked.has(String(s.role||'').trim().toLowerCase()));
};
const exact=(requirements,skills)=>requirements.length>0&&requirements.every(r=>roleFits(r,skills));
const matches=(requirements,skills)=>requirements.filter(r=>roleFits(r,skills)).length;
const numericRating=p=>{
 if(!p)return 0;
 const avg=averageSkillRating(p.skills);
 const stored=Number(p.rating);
 if(!isRatingPublic(p)){
  if(avg!==null)return avg;
  return Number.isFinite(stored)&&stored>0?stored:0;
 }
 if(Number.isFinite(stored)&&stored>0)return stored;
 return avg??0;
};
const shownRating=p=>{
 const n=numericRating(p);
 return n>0?n.toFixed(1):'—';
};
const shownPublicRating=p=>{
 if(!p||!isRatingPublic(p))return null;
 const stored=Number(p.rating);
 return Number.isFinite(stored)&&stored>0?stored.toFixed(1):null;
};
const ratingSourceLabel=p=>(isRatingPublic(p)?'Teammate avg':'Newcomer');
const getPublicTeamRating=(teamProfile,members=[])=>{
 if(teamProfile&&teamProfile.ratedMemberCount!==undefined){
  const n=Number(teamProfile.avgRating);
  return {
   avgRating:teamProfile.ratedMemberCount>0&&Number.isFinite(n)&&n>0?n:null,
   ratedMemberCount:Number(teamProfile.ratedMemberCount||0),
   newcomerCount:Number(teamProfile.newcomerCount||0)
  };
 }
 const list=Array.isArray(members)?members.filter(Boolean):[];
 const rated=list.filter(m=>isRatingPublic(m)&&Number(m.rating)>0).map(m=>Number(m.rating));
 const newcomerCount=list.filter(m=>isNewcomerProfile(m)).length;
 return {
  avgRating:rated.length?Number((rated.reduce((s,x)=>s+x,0)/rated.length).toFixed(2)):null,
  ratedMemberCount:rated.length,
  newcomerCount
 };
};
const dedupeById=list=>{
 const seen=new Set();
 const out=[];
 for(const item of (list||[])){
  if(!item)continue;
  const key=item.id;
  if(key!=null){
   if(seen.has(key))continue;
   seen.add(key);
  }
  out.push(item);
 }
 return out;
};
const sanitizeProject=p=>{
 if(!p||typeof p!=='object')return p;
 const members=dedupeById(p.members||[]);
 const memberIds=new Set(members.map(m=>m.id).filter(Boolean));
 const allMembers=Array.isArray(p.allMembers)&&p.allMembers.length?dedupeById(p.allMembers):p.allMembers;
 const joinRequests=Array.isArray(p.joinRequests)
  ? dedupeById(p.joinRequests).filter(j=>j?.person?.id&&!memberIds.has(j.person.id))
  : p.joinRequests;
 return {
  ...p,
  members,
  ...(allMembers!==undefined?{allMembers}:{}),
  ...(joinRequests!==undefined?{joinRequests}:{})
 };
};
const sanitizeProjects=list=>(Array.isArray(list)?list:[]).map(sanitizeProject).filter(Boolean);
const activeProject=(u,projects)=>projects.find(p=>p.status==='active'&&p.members.some(m=>m.id===u.id)&&!(p.leftMemberIds||[]).includes(u.id));
const byRating=(a,b)=>numericRating(b)-numericRating(a)||(b.completedProjects||0)-(a.completedProjects||0);
const isLargeInlineImage=v=>typeof v==='string'&&v.startsWith('data:image/')&&v.length>120000;
const stripLargeInlineImages=(key,value)=>isLargeInlineImage(value)?null:value;
const safeRemoveItem=key=>{try{localStorage.removeItem(key)}catch{}};
const persist=(key,value)=>{
 try{
  localStorage.setItem(key,JSON.stringify(value));
 }catch(err){
  const isQuota=err?.name==='QuotaExceededError'||err?.name==='NS_ERROR_DOM_QUOTA_REACHED'||err?.code===22||err?.code===1014;
  if(!isQuota)return;
  try{
   localStorage.setItem(key,JSON.stringify(value,stripLargeInlineImages));
  }catch{
   // Browser storage is full; keep state in memory without crashing the UI.
  }
 }
};
const load=(key,fallback)=>{try{const raw=localStorage.getItem(key);return raw==null?fallback:(JSON.parse(raw)??fallback)}catch{return fallback}};
const demoUser=()=>({id:'demo-user',username:'JordanD',about:'',avatar_url:null,avatar_visibility:'public',allowedViewerIds:[],allowedViewers:[],rating:0,completedProjects:0,ratedProjectsCount:0,isNewcomer:true,ratingVisible:false,skills:[],requirements:[],optionalRequirements:[],prohibitedRoles:[],profileComplete:false});

function BrandMark({className='mark'}){
 return (
  <span className={className} aria-hidden="true">
   <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
     <linearGradient id="pc-brand-grad" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stopColor="#315d4c"/>
      <stop offset="100%" stopColor="#173328"/>
     </linearGradient>
    </defs>
    <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#pc-brand-grad)"/>
    <circle cx="18" cy="26" r="5" fill="#d9ead3"/>
    <path d="M10.5 45.5C10.5 39.8 14.3 36 18.8 36C20.9 36 22.8 36.8 24.3 38.2" stroke="#d9ead3" strokeWidth="5.2" strokeLinecap="round"/>
    <circle cx="46" cy="26" r="5" fill="#d9ead3"/>
    <path d="M53.5 45.5C53.5 39.8 49.7 36 45.2 36C43.1 36 41.2 36.8 39.7 38.2" stroke="#d9ead3" strokeWidth="5.2" strokeLinecap="round"/>
    <circle cx="32" cy="20" r="6.4" fill="#c9f36a"/>
    <path d="M20.5 48.5C20.5 40.6 25.4 35.5 32 35.5C38.6 35.5 43.5 40.6 43.5 48.5" stroke="#c9f36a" strokeWidth="6.4" strokeLinecap="round"/>
   </svg>
  </span>
 );
}

function UserAvatar({person,name,avatarUrl,className='person-avatar',alt}){
 const url=avatarUrl!==undefined?avatarUrl:(person?.avatar_url||null);
 const displayName=name||person?.username||'Member';
 const initials=(displayName.trim().slice(0,2)||'M').toUpperCase();
 const [imgFailed,setImgFailed]=useState(false);
 useEffect(()=>{setImgFailed(false);},[url]);
 if(url&&!imgFailed){
  return (
   <span className={`${className} has-avatar-img`}>
    <img
     className="avatar-img"
     src={url}
     alt={alt||`${displayName}'s profile picture`}
     onError={()=>setImgFailed(true)}
    />
   </span>
  );
 }
 return <span className={className}>{initials}</span>;
}

function readFileAsDataUrl(file){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>{
   const raw=String(reader.result||'');
   if(!raw||typeof document==='undefined'||typeof Image==='undefined'){resolve(raw);return;}
   const img=new Image();
   img.onload=()=>{
    try{
     const maxDim=256;
     const scale=Math.min(1,maxDim/Math.max(img.width||1,img.height||1));
     const width=Math.max(1,Math.round((img.width||1)*scale));
     const height=Math.max(1,Math.round((img.height||1)*scale));
     const canvas=document.createElement('canvas');
     canvas.width=width;
     canvas.height=height;
     const ctx=canvas.getContext('2d');
     if(!ctx){resolve(raw);return;}
     ctx.drawImage(img,0,0,width,height);
     let compressed=canvas.toDataURL('image/webp',0.82);
     if(!compressed||compressed.length>120000||!compressed.startsWith('data:image/webp')){
      compressed=canvas.toDataURL('image/jpeg',0.8);
     }
     resolve(compressed&&compressed.length<raw.length?compressed:raw);
    }catch{
     resolve(raw);
    }
   };
   img.onerror=()=>resolve(raw);
   img.src=raw;
  };
  reader.onerror=()=>reject(new Error('Could not read the selected image file.'));
  reader.readAsDataURL(file);
 });
}

function AvatarSettingsCard({user,token,demoCandidates=[],onUpdated,notify}){
 const [visibility,setVisibility]=useState(user?.avatar_visibility||'public');
 const [selectedViewers,setSelectedViewers]=useState(()=>{
  if(Array.isArray(user?.allowedViewers)&&user.allowedViewers.length)return user.allowedViewers;
  const idSet=new Set(user?.allowedViewerIds||[]);
  return demoCandidates.filter(c=>idSet.has(c.id));
 });
 const [selectedFile,setSelectedFile]=useState(null);
 const [previewUrl,setPreviewUrl]=useState(null);
 const [fileError,setFileError]=useState('');
 const [viewerQuery,setViewerQuery]=useState('');
 const [candidates,setCandidates]=useState([]);
 const [candidatesLoading,setCandidatesLoading]=useState(false);
 const [saving,setSaving]=useState(false);
 const [removing,setRemoving]=useState(false);
 const fileInputRef=useRef(null);

 useEffect(()=>{
  setVisibility(['public','team_only','selected_people'].includes(user?.avatar_visibility)?user.avatar_visibility:'public');
  if(Array.isArray(user?.allowedViewers)&&user.allowedViewers.length){
   setSelectedViewers(user.allowedViewers);
  }else if(Array.isArray(user?.allowedViewerIds)&&user.allowedViewerIds.length){
   const idSet=new Set(user.allowedViewerIds);
   setSelectedViewers(demoCandidates.filter(c=>idSet.has(c.id)));
  }else{
   setSelectedViewers([]);
  }
 },[user?.id,user?.avatar_visibility,user?.allowedViewerIds,user?.allowedViewers]);

 useEffect(()=>{
  return ()=>{
   if(previewUrl)URL.revokeObjectURL(previewUrl);
  };
 },[previewUrl]);

 useEffect(()=>{
  if(visibility!=='selected_people')return;
  if(!token){
   const q=viewerQuery.trim().toLowerCase();
   const list=demoCandidates.filter(c=>!q||c.username.toLowerCase().includes(q));
   setCandidates(list);
   setCandidatesLoading(false);
   return;
  }
  let cancelled=false;
  const delay=viewerQuery.trim()?180:0;
  const timer=setTimeout(async()=>{
   setCandidatesLoading(true);
   try{
    const qs=viewerQuery.trim()?`?q=${encodeURIComponent(viewerQuery.trim())}`:'';
    const rows=await api(`/profile/avatar-viewer-candidates${qs}`,{token});
    if(!cancelled)setCandidates(Array.isArray(rows)?rows:[]);
   }catch{
    if(!cancelled)setCandidates([]);
   }finally{
    if(!cancelled)setCandidatesLoading(false);
   }
  },delay);
  return ()=>{
   cancelled=true;
   clearTimeout(timer);
  };
 },[visibility,viewerQuery,token,demoCandidates]);

 const clearPendingFile=()=>{
  if(previewUrl)URL.revokeObjectURL(previewUrl);
  setPreviewUrl(null);
  setSelectedFile(null);
  setFileError('');
  if(fileInputRef.current)fileInputRef.current.value='';
 };

 const handleFilePick=e=>{
  const file=e.target.files?.[0]||null;
  setFileError('');
  if(!file)return;
  const lowerName=String(file.name||'').toLowerCase();
  const validExt=/\.(jpe?g|png|webp)$/i.test(lowerName);
  const validMime=AVATAR_ACCEPT_TYPES.includes(file.type)||(!file.type&&validExt);
  if(!validMime){
   setFileError('Please select a JPEG, PNG, or WEBP image.');
   if(fileInputRef.current)fileInputRef.current.value='';
   return;
  }
  if(file.size>AVATAR_MAX_BYTES){
   setFileError('Profile picture must be 2 MB or smaller.');
   if(fileInputRef.current)fileInputRef.current.value='';
   return;
  }
  if(previewUrl)URL.revokeObjectURL(previewUrl);
  setSelectedFile(file);
  setPreviewUrl(URL.createObjectURL(file));
 };

 const selectedIdSet=useMemo(()=>new Set(selectedViewers.map(v=>v.id)),[selectedViewers]);

 const toggleViewer=candidate=>{
  if(!candidate?.id||candidate.id===user?.id)return;
  setSelectedViewers(prev=>{
   if(prev.some(v=>v.id===candidate.id)){
    return prev.filter(v=>v.id!==candidate.id);
   }
   return [...prev,{id:candidate.id,username:candidate.username,avatar_url:candidate.avatar_url||null}];
  });
 };

 const handleSave=async()=>{
  if(saving||removing||fileError)return;
  setSaving(true);
  try{
   if(token){
    const formData=new FormData();
    if(selectedFile)formData.append('avatar',selectedFile);
    formData.append('visibility',visibility);
    formData.append('allowedViewerIds',JSON.stringify(visibility==='selected_people'?selectedViewers.map(v=>v.id):[]));
    const updated=await api('/profile/avatar',{method:'POST',token,body:formData});
    clearPendingFile();
    onUpdated(updated);
    notify('Profile picture and visibility settings saved.');
    return;
   }
   let nextAvatarUrl=user?.avatar_url||null;
   if(selectedFile){
    nextAvatarUrl=await readFileAsDataUrl(selectedFile);
   }
   const nextViewers=visibility==='selected_people'?selectedViewers:[];
   clearPendingFile();
   onUpdated({
    ...user,
    avatar_url:nextAvatarUrl,
    avatar_visibility:visibility,
    allowedViewerIds:nextViewers.map(v=>v.id),
    allowedViewers:nextViewers
   });
   notify('Profile picture and visibility settings saved.');
  }catch(err){
   notify(err.message||'Could not update profile picture settings.');
  }finally{
   setSaving(false);
  }
 };

 const handleRemove=async()=>{
  if(removing||saving)return;
  if(!user?.avatar_url){
   clearPendingFile();
   return;
  }
  setRemoving(true);
  try{
   if(token){
    const updated=await api('/profile/avatar',{method:'DELETE',token});
    clearPendingFile();
    onUpdated(updated);
    notify('Profile picture removed.');
    return;
   }
   clearPendingFile();
   onUpdated({
    ...user,
    avatar_url:null,
    allowedViewerIds:[],
    allowedViewers:[]
   });
   notify('Profile picture removed.');
  }catch(err){
   notify(err.message||'Could not remove profile picture.');
  }finally{
   setRemoving(false);
  }
 };

 const shownPreviewUrl=previewUrl||(user?.avatar_url||null);
 const savedIdsKey=[...(user?.allowedViewerIds||[])].sort().join(',');
 const draftIdsKey=(visibility==='selected_people'?selectedViewers.map(v=>v.id):[]).sort().join(',');
 const hasChanges=Boolean(selectedFile)||visibility!==(user?.avatar_visibility||'public')||savedIdsKey!==draftIdsKey;

 return (
  <section className="panel profile-view avatar-settings-card">
   <div className="avatar-settings-head">
    <div>
     <h2>Profile picture & visibility</h2>
     <p className="tiny-muted">Upload a JPEG, PNG, or WEBP image (max 2 MB) and choose who can view it.</p>
    </div>
    {hasChanges&&<span className="tag need">Unsaved changes</span>}
   </div>

   <div className="avatar-preview-row">
    <UserAvatar
     person={user}
     avatarUrl={shownPreviewUrl}
     className="avatar avatar-preview-circle"
    />
    <div className="avatar-upload-meta">
     <div className="avatar-upload-actions">
      <input
       ref={fileInputRef}
       type="file"
       accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
       className="sr-only-input"
       aria-label="Choose profile picture image"
       onChange={handleFilePick}
      />
      <button
       type="button"
       className="button light small"
       disabled={saving||removing}
       onClick={()=>fileInputRef.current?.click()}
      >
       {shownPreviewUrl?'Change photo':'Upload photo'}
      </button>
      {selectedFile&&(
       <button type="button" className="textbtn" onClick={clearPendingFile}>Cancel selection</button>
      )}
      {user?.avatar_url&&!selectedFile&&(
       <button
        type="button"
        className="button ghost small"
        disabled={saving||removing}
        onClick={handleRemove}
       >
        {removing?'Removing...':'Remove photo'}
       </button>
      )}
     </div>
     <small className="tiny-muted">
      {selectedFile
       ? `Ready to upload: ${selectedFile.name} (${Math.max(1,Math.round(selectedFile.size/1024))} KB)`
       : user?.avatar_url
        ? 'Live picture active. If hidden from someone, they see your initials instead.'
        : 'No photo uploaded yet — your initials are shown.'}
     </small>
     {fileError&&<div className="avatar-error-text" role="alert">{fileError}</div>}
    </div>
   </div>

   <div className="visibility-block">
    <h3>Who can see your profile picture?</h3>
    <div className="visibility-grid" role="radiogroup" aria-label="Profile picture visibility">
     {AVATAR_VISIBILITY_OPTIONS.map(opt=>{
      const active=visibility===opt.value;
      return (
       <button
        key={opt.value}
        type="button"
        role="radio"
        aria-checked={active}
        className={active?'visibility-option active':'visibility-option'}
        onClick={()=>setVisibility(opt.value)}
       >
        <span className="visibility-option-top">
         <b>{opt.label}</b>
         <span className={active?'vis-dot active':'vis-dot'} aria-hidden="true"/>
        </span>
        <small>{opt.hint}</small>
       </button>
      );
     })}
    </div>
   </div>

   {visibility==='selected_people'&&(
    <div className="viewer-picker-box">
     <div className="viewer-picker-head">
      <div>
       <h4>Allowed viewers ({selectedViewers.length})</h4>
       <p className="tiny-muted">Search and select specific members who can view your profile picture.</p>
      </div>
     </div>
     {selectedViewers.length>0&&(
      <div className="viewer-selected-chips" aria-label="Selected viewers">
       {selectedViewers.map(v=>(
        <span className="viewer-chip" key={v.id}>
         <UserAvatar person={v} className="mini-chip-avatar"/>
         <span>{v.username}</span>
         <button
          type="button"
          className="viewer-chip-remove"
          aria-label={`Remove ${v.username}`}
          onClick={()=>toggleViewer(v)}
         >
          ×
         </button>
        </span>
       ))}
      </div>
     )}
     <div className="search-input-box viewer-search-box">
      <svg className="role-search-icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
       <circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" strokeWidth="2"/>
       <path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
      </svg>
      <input
       type="text"
       className="search-text-input"
       aria-label="Search users to allow avatar access"
       placeholder="Search users by username..."
       value={viewerQuery}
       onChange={e=>setViewerQuery(e.target.value)}
      />
      {viewerQuery&&(
       <button type="button" className="role-search-clear" aria-label="Clear viewer search" onClick={()=>setViewerQuery('')}>×</button>
      )}
     </div>
     <div className="viewer-candidate-list">
      {candidatesLoading?(
       <div className="tiny-muted compose-empty">Searching users...</div>
      ):candidates.length?(
       candidates.map(c=>{
        const checked=selectedIdSet.has(c.id);
        return (
         <button
          key={c.id}
          type="button"
          className={checked?'viewer-candidate-row selected':'viewer-candidate-row'}
          onClick={()=>toggleViewer(c)}
         >
          <UserAvatar person={c} className="person-avatar vote-avatar"/>
          <span className="compose-member-copy">
           <b>{c.username}</b>
           <small>{c.completedProjects||0} {(c.completedProjects||0)===1?'project':'projects'}</small>
          </span>
          <span className={checked?'tag need':'tag'}>{checked?'Selected':'Select'}</span>
         </button>
        );
       })
      ):(
       <div className="tiny-muted compose-empty">No matching users found.</div>
      )}
     </div>
    </div>
   )}

   <div className="avatar-settings-foot">
    <button
     type="button"
     className="button"
     disabled={saving||removing||Boolean(fileError)||(!hasChanges&&!selectedFile)}
     onClick={handleSave}
    >
     {saving?'Saving...':'Save picture & visibility'}
    </button>
   </div>
  </section>
 );
}

function StarIcon({filled,size=18}){
 return (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={filled?'star-svg filled':'star-svg'}>
   <path d="M12 2.4l2.92 5.92 6.53.95-4.72 4.6 1.11 6.5L12 17.3l-5.84 3.07 1.11-6.5-4.72-4.6 6.53-.95L12 2.4z"/>
  </svg>
 );
}

function StarRating({value,onChange,roleName,mode='skill'}){
 const [hover,setHover]=useState(0);
 const shown=hover||value;
 const caption=mode==='skill'
  ? `${value} / 5 · ${SKILL_LEVELS[value]}`
  : (value===1?'1★+ · Any level':value===5?'5★ · Expert only':`${value}★+ minimum`);
 return (
  <div className="star-row">
   <span className="star-caption-label">{mode==='skill'?'Self-assessed rating':'Minimum rating'}</span>
   <div className="star-picker" role="radiogroup" aria-label={`${mode==='skill'?'Self-assessed':'Minimum'} rating for ${roleName}`} onMouseLeave={()=>setHover(0)}>
    {[1,2,3,4,5].map(n=>(
     <button
      key={n}
      type="button"
      role="radio"
      aria-checked={value===n}
      aria-label={`${n} ${n===1?'star':'stars'}`}
      className={n<=shown?'star-btn active':'star-btn'}
      onMouseEnter={()=>setHover(n)}
      onClick={()=>onChange(n)}
     >
      <StarIcon filled={n<=shown} size={20}/>
     </button>
    ))}
   </div>
   <span className="star-value">{caption}</span>
  </div>
 );
}

function StarBadge({value,suffix=''}){
 return (
  <span className="star-inline" aria-label={`${value} out of 5 stars`}>
   {[1,2,3,4,5].map(n=><StarIcon key={n} filled={n<=value} size={12}/>)}
   <em>{value}/5{suffix}</em>
  </span>
 );
}

function NewcomerBadge({title='Shown until this member receives ratings from 3 projects'}){
 return <span className="newcomer-tag" title={title}>Newcomer</span>;
}

function HighlightText({text,query}){
 const clean=query.trim();
 if(!clean)return text;
 const lower=text.toLowerCase();
 const needle=clean.toLowerCase();
 const idx=lower.indexOf(needle);
 if(idx===-1)return text;
 return (
  <>
   {text.slice(0,idx)}
   <mark className="role-option-mark">{text.slice(idx,idx+needle.length)}</mark>
   {text.slice(idx+needle.length)}
  </>
 );
}

function RoleSearchPicker({
 onSelect,
 selectedRoles=[],
 blockedRoles=[],
 placeholder='Search roles to add...',
 variant='default',
 ariaLabel='Search roles'
}){
 const [query,setQuery]=useState('');
 const [open,setOpen]=useState(false);
 const [activeIndex,setActiveIndex]=useState(0);
 const wrapRef=useRef(null);
 const inputRef=useRef(null);
 const listRef=useRef(null);
 const listId=useId();

 const selectedSet=useMemo(
  ()=>new Set(selectedRoles.map(r=>String(r||'').toLowerCase())),
  [selectedRoles]
 );
 const blockedSet=useMemo(
  ()=>new Set(blockedRoles.map(r=>String(r||'').toLowerCase())),
  [blockedRoles]
 );

 const availableEntries=useMemo(
  ()=>ROLE_ENTRIES.filter(e=>{
   const key=e.role.toLowerCase();
   return !selectedSet.has(key)&&!blockedSet.has(key);
  }),
  [selectedSet,blockedSet]
 );

 const filteredEntries=useMemo(()=>{
  const raw=query.trim().toLowerCase();
  if(!raw)return availableEntries;
  const tokens=raw.split(/\s+/).filter(Boolean);
  const scored=[];
  for(const entry of availableEntries){
   const roleLower=entry.role.toLowerCase();
   const catLower=entry.category.toLowerCase();
   const combined=`${roleLower} ${catLower}`;
   if(!tokens.every(t=>combined.includes(t)))continue;
   let rank=4;
   if(roleLower===raw)rank=0;
   else if(roleLower.startsWith(raw))rank=1;
   else if(roleLower.includes(raw))rank=2;
   else if(catLower.includes(raw))rank=3;
   scored.push({entry,rank});
  }
  scored.sort((a,b)=>a.rank-b.rank||a.entry.role.localeCompare(b.entry.role));
  return scored.map(s=>s.entry);
 },[availableEntries,query]);

 const groupedAvailable=useMemo(()=>{
  if(query.trim())return null;
  const out=[];
  let cursor=0;
  for(const group of ROLE_CATEGORIES){
   const items=group.roles.filter(r=>{
    const key=r.toLowerCase();
    return !selectedSet.has(key)&&!blockedSet.has(key);
   });
   if(items.length){
    out.push({
     category:group.category,
     items:items.map(role=>({role,category:group.category,index:cursor++}))
    });
   }
  }
  return out;
 },[query,selectedSet,blockedSet]);

 const duplicateReason=useMemo(()=>{
  const raw=query.trim().toLowerCase();
  if(!raw||filteredEntries.length>0)return '';
  const exactEntry=ROLE_ENTRIES.find(e=>e.role.toLowerCase()===raw);
  if(!exactEntry)return '';
  if(selectedSet.has(raw))return `"${exactEntry.role}" is already added in this section.`;
  if(blockedSet.has(raw))return `"${exactEntry.role}" is already used in another Looking for section.`;
  return '';
 },[query,filteredEntries.length,selectedSet,blockedSet]);

 useEffect(()=>{
  setActiveIndex(0);
 },[query,open]);

 useEffect(()=>{
  if(!open)return;
  const onOutside=e=>{
   if(wrapRef.current&&!wrapRef.current.contains(e.target)){
    setOpen(false);
   }
  };
  document.addEventListener('mousedown',onOutside);
  return ()=>document.removeEventListener('mousedown',onOutside);
 },[open]);

 useEffect(()=>{
  if(!open||!listRef.current)return;
  const activeEl=listRef.current.querySelector(`[data-role-idx="${activeIndex}"]`);
  if(activeEl&&typeof activeEl.scrollIntoView==='function'){
   activeEl.scrollIntoView({block:'nearest'});
  }
 },[activeIndex,open]);

 const choose=role=>{
  onSelect(role);
  setQuery('');
  setActiveIndex(0);
  setOpen(false);
 };

 const onKeyDown=e=>{
  if(e.key==='ArrowDown'){
   e.preventDefault();
   if(!open){setOpen(true);return;}
   if(filteredEntries.length){
    setActiveIndex(i=>(i+1)%filteredEntries.length);
   }
  }else if(e.key==='ArrowUp'){
   e.preventDefault();
   if(!open){setOpen(true);return;}
   if(filteredEntries.length){
    setActiveIndex(i=>(i-1+filteredEntries.length)%filteredEntries.length);
   }
  }else if(e.key==='Enter'){
   if(open&&filteredEntries.length){
    e.preventDefault();
    const target=filteredEntries[activeIndex]||filteredEntries[0];
    if(target)choose(target.role);
   }
  }else if(e.key==='Escape'){
   if(open){
    e.preventDefault();
    setOpen(false);
   }
  }
 };

 const hasQuery=Boolean(query.trim());
 const activeOptionId=open&&filteredEntries[activeIndex]?`${listId}-opt-${activeIndex}`:undefined;

 return (
  <div className={variant==='prohibited'?'role-picker role-picker-prohibited':'role-picker'} ref={wrapRef}>
   <div className="role-search-wrap">
    <svg className="role-search-icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
     <circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" strokeWidth="2"/>
     <path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
    </svg>
    <input
     ref={inputRef}
     type="text"
     role="combobox"
     aria-label={ariaLabel}
     aria-expanded={open}
     aria-controls={listId}
     aria-activedescendant={activeOptionId}
     aria-autocomplete="list"
     autoComplete="off"
     className="role-search-input"
     value={query}
     placeholder={availableEntries.length?placeholder:'All roles have been assigned'}
     disabled={availableEntries.length===0&&!hasQuery}
     onFocus={()=>setOpen(true)}
     onChange={e=>{
      setQuery(e.target.value);
      if(!open)setOpen(true);
     }}
     onKeyDown={onKeyDown}
    />
    {hasQuery?(
     <button
      type="button"
      className="role-search-clear"
      aria-label="Clear role search"
      onMouseDown={e=>e.preventDefault()}
      onClick={()=>{
       setQuery('');
       setOpen(true);
       inputRef.current?.focus();
      }}
     >
      ×
     </button>
    ):(
     <span className="role-search-count" aria-hidden="true">{availableEntries.length}</span>
    )}
   </div>
   {open&&(
    <div className="role-dropdown" id={listId} role="listbox" aria-label={ariaLabel} ref={listRef}>
     <div className="role-dropdown-meta">
      {hasQuery
       ? `${filteredEntries.length} matching ${filteredEntries.length===1?'role':'roles'}`
       : `${availableEntries.length} roles · type to filter by role or category`}
     </div>
     {filteredEntries.length===0?(
      <div className="role-option-empty">
       {duplicateReason||`No available roles match "${query.trim()}".`}
      </div>
     ):groupedAvailable?(
      groupedAvailable.map(group=>(
       <div key={group.category} className="role-group">
        <div className="role-group-label">{group.category}</div>
        {group.items.map(item=>(
         <button
          key={item.role}
          id={`${listId}-opt-${item.index}`}
          data-role-idx={item.index}
          type="button"
          role="option"
          aria-selected={item.index===activeIndex}
          className={item.index===activeIndex?'role-option active':'role-option'}
          onMouseEnter={()=>setActiveIndex(item.index)}
          onMouseDown={e=>{e.preventDefault();choose(item.role);}}
         >
          <span className="role-option-name">{item.role}</span>
          <span className="role-option-add">{variant==='prohibited'?'Prohibit':'+ Add'}</span>
         </button>
        ))}
       </div>
      ))
     ):(
      filteredEntries.map((entry,idx)=>(
       <button
        key={entry.role}
        id={`${listId}-opt-${idx}`}
        data-role-idx={idx}
        type="button"
        role="option"
        aria-selected={idx===activeIndex}
        className={idx===activeIndex?'role-option active':'role-option'}
        onMouseEnter={()=>setActiveIndex(idx)}
        onMouseDown={e=>{e.preventDefault();choose(entry.role);}}
       >
        <span className="role-option-name">
         <HighlightText text={entry.role} query={query}/>
        </span>
        <span className="role-option-right">
         <span className="role-option-cat">{entry.category}</span>
         <span className="role-option-add">{variant==='prohibited'?'Prohibit':'+ Add'}</span>
        </span>
       </button>
      ))
     )}
    </div>
   )}
  </div>
 );
}

function RoleRows({value,onChange,label,hint,mode='skill',blockedRoles=[],compact=false}){
 const ratingKey=mode==='skill'?'selfRating':'minRating';
 const defaultStars=mode==='skill'?3:1;
 const selectedNames=value.map(v=>v.role);
 const update=(i,stars)=>onChange(value.map((x,n)=>n===i?{...x,[ratingKey]:stars}:x));
 const placeholder=mode==='skill'
  ? 'Search roles you do (e.g. Animator, Backend, Audio)...'
  : `Search ${label.toLowerCase()} (e.g. Programmer, 3D, Design)...`;
 return (
  <div className={compact?'role-subeditor':'role-editor'}>
   {compact?<h4>{label}</h4>:<h3>{label}</h3>}
   <p className="muted">{hint}</p>
   {value.map((item,i)=>(
    <div className="role-row" key={item.role}>
     <div className="role-row-head">
      <b>{item.role}</b>
      <button type="button" className="textbtn" onClick={()=>onChange(value.filter((_,n)=>n!==i))}>Remove</button>
     </div>
     <StarRating
      value={clampStars(item[ratingKey],defaultStars)}
      onChange={stars=>update(i,stars)}
      roleName={item.role}
      mode={mode}
     />
    </div>
   ))}
   <RoleSearchPicker
    selectedRoles={selectedNames}
    blockedRoles={blockedRoles}
    placeholder={placeholder}
    ariaLabel={`Search ${label}`}
    onSelect={role=>onChange([...value,{role,[ratingKey]:defaultStars}])}
   />
  </div>
 );
}

function ProhibitedRoleRows({value,onChange,blockedRoles=[]}){
 return (
  <div className="role-subeditor prohibited-subeditor">
   <h4>Prohibited roles</h4>
   <p className="muted">Exclude anyone who has these roles, regardless of their skill level.</p>
   {value.length>0&&(
    <div className="prohibited-list">
     {value.map(role=>(
      <div className="prohibited-chip" key={role}>
       <span>{role}</span>
       <button type="button" className="chip-remove" aria-label={`Remove prohibited role ${role}`} onClick={()=>onChange(value.filter(r=>r!==role))}>Remove</button>
      </div>
     ))}
    </div>
   )}
   <RoleSearchPicker
    selectedRoles={value}
    blockedRoles={blockedRoles}
    variant="prohibited"
    placeholder="Search roles to prohibit (e.g. Producer, HR, Web3)..."
    ariaLabel="Search prohibited roles"
    onSelect={role=>onChange([...value,role])}
   />
  </div>
 );
}

function LookingForEditor({
 required,
 optional,
 prohibited,
 onRequiredChange,
 onOptionalChange,
 onProhibitedChange,
 title='Looking for',
 subtitle='Set required teammate roles, optional nice-to-have roles, and roles you want to exclude.',
 layout='stack'
}){
 const reqNames=required.map(r=>r.role);
 const optNames=optional.map(r=>r.role);
 return (
  <div className={layout==='grid'?'looking-for-group looking-for-compact':'looking-for-group'}>
   {title&&(
    <div className="looking-for-head">
     <h3>{title}</h3>
     {subtitle&&<p className="muted">{subtitle}</p>}
    </div>
   )}
   <div className={layout==='grid'?'looking-for-grid':'looking-for-stack'}>
    <RoleRows
     compact
     value={required}
     onChange={onRequiredChange}
     blockedRoles={[...optNames,...prohibited]}
     label="Required roles"
     hint="Must-have roles and minimum 1–5★ rating."
     mode="requirement"
    />
    <RoleRows
     compact
     value={optional}
     onChange={onOptionalChange}
     blockedRoles={[...reqNames,...prohibited]}
     label="Optional roles"
     hint="Nice-to-have roles (1–5★ min). Boosts rank."
     mode="requirement"
    />
    <ProhibitedRoleRows
     value={prohibited}
     onChange={onProhibitedChange}
     blockedRoles={[...reqNames,...optNames]}
    />
   </div>
  </div>
 );
}

function PersonCard({
 person,
 onOpen,
 onInvite,
 onNominate,
 isWaitingVote=false,
 matched,
 total,
 optionalMatched,
 optionalTotal,
 highlightRequired=[],
 highlightOptional=[],
 inviteState=null,
 onOpenInvites,
 isTeamInvite=false
}){
 const serverReqSet=Array.isArray(person.matchedRequiredRoles)
  ? new Set(person.matchedRequiredRoles.map(r=>String(r||'').toLowerCase()))
  : null;
 const serverOptSet=Array.isArray(person.matchedOptionalRoles)
  ? new Set(person.matchedOptionalRoles.map(r=>String(r||'').toLowerCase()))
  : null;
 const reqHit=skill=>serverReqSet
  ? serverReqSet.has(skill.role.toLowerCase())
  : highlightRequired.some(need=>need.role.toLowerCase()===skill.role.toLowerCase()&&skill.selfRating!==null&&clampStars(skill.selfRating,3)>=clampStars(need.minRating,1));
 const optHit=skill=>serverOptSet
  ? serverOptSet.has(skill.role.toLowerCase())
  : highlightOptional.some(need=>need.role.toLowerCase()===skill.role.toLowerCase()&&skill.selfRating!==null&&clampStars(skill.selfRating,3)>=clampStars(need.minRating,1));
 const visibleSkills=(person.skills||[]).slice(0,5);
 const extraSkillCount=Math.max(0,(person.skills||[]).length-visibleSkills.length);
 const visibleNeeds=(person.requirements||[]).slice(0,3);
 const extraNeedCount=Math.max(0,(person.requirements||[]).length-visibleNeeds.length);
 const publicRating=shownPublicRating(person);
 const newcomer=isNewcomerProfile(person)||!publicRating;
 return (
  <article className="person-card polished-card">
   <button type="button" className="person-main" onClick={()=>onOpen(person)}>
    <UserAvatar person={person} className="person-avatar"/>
    <span className="person-copy">
     <span className="person-name-row">
      <strong>{person.username}</strong>
      {newcomer&&<NewcomerBadge/>}
     </span>
     {person.about
      ? <span className="person-bio">{person.about}</span>
      : <small>{person.skills.map(s=>s.role).join('  ·  ')||'No description added yet.'}</small>}
    </span>
    <span className="ratingbox rating-badge">
     {newcomer
      ? <b className="newcomer-rating-label">Newcomer</b>
      : <b><StarIcon filled size={13}/> {publicRating}</b>}
     <small>{person.completedProjects||0} {(person.completedProjects||0)===1?'project':'projects'}</small>
    </span>
   </button>
   <div className="card-skills-wrap">
    <div className="tags">
     {visibleSkills.map(s=>{
      const isReq=reqHit(s);
      const isOpt=!isReq&&optHit(s);
      return (
       <span className={`tag role-star-tag${isReq?' tag-req-hit':isOpt?' tag-opt-hit':''}`} key={s.role}>
        {s.role}
       </span>
      );
     })}
     {extraSkillCount>0&&<span className="tag tag-more">+{extraSkillCount} more</span>}
    </div>
    {(visibleNeeds.length>0||(person.prohibitedRoles||[]).length>0)&&(
     <div className="card-seeking">
      {visibleNeeds.length>0&&(
       <span>
        <b>Needs:</b> {visibleNeeds.map(r=>`${r.role} ${clampStars(r.minRating,1)}★+`).join(', ')}
        {extraNeedCount>0?` +${extraNeedCount}`:''}
       </span>
      )}
      {(person.prohibitedRoles||[]).length>0&&(
       <span className="card-prohib-count">
        Excludes {person.prohibitedRoles.length} {person.prohibitedRoles.length===1?'role':'roles'}
       </span>
      )}
     </div>
    )}
   </div>
   {matched!==undefined&&(
    <div className="coverage">
     <span>Required <b>{matched}/{total}</b></span>
     <span className="coveragebar"><i style={{width:(total?matched/total*100:0)+'%'}}/></span>
     {optionalTotal>0&&<span className="optional-hit">+{optionalMatched||0}/{optionalTotal} optional</span>}
    </div>
   )}
   {matched===undefined&&optionalTotal>0&&(
    <div className="coverage">
     <span>Optional <b>{optionalMatched||0}/{optionalTotal}</b></span>
     <span className="coveragebar"><i style={{width:(optionalTotal?(optionalMatched||0)/optionalTotal*100:0)+'%'}}/></span>
    </div>
   )}
   <div className="person-foot">
    <button type="button" className="textbtn" onClick={()=>onOpen(person)}>View profile</button>
    <div className="actions">
     {isTeamInvite&&onNominate&&(
      isWaitingVote
       ? <span className="tag need">In vote queue</span>
       : <button type="button" className="button light small" onClick={()=>onNominate(person)}>Propose for vote</button>
     )}
     {inviteState==='sent'?(
      <button type="button" className="button small invite-sent-btn" onClick={()=>onOpenInvites&&onOpenInvites('sent')}>Invite sent</button>
     ):inviteState==='received'?(
      <button type="button" className="button light small" onClick={()=>onOpenInvites&&onOpenInvites('received')}>Respond to invite</button>
     ):(
      <button type="button" className="button small" onClick={()=>onInvite(person)}>{isTeamInvite?'Invite to team':'Invite to project'}</button>
     )}
    </div>
   </div>
  </article>
 );
}

function TeamProfileBreakdown({teamProfile,compact=false}){
 if(!teamProfile)return null;
 const {
  offeredRoles=[],
  requiredRoles=[],
  fulfilledRequiredRoles=[],
  optionalRoles=[],
  prohibitedDetails=[],
  prohibitedRoles=[]
 }=teamProfile;
 return (
  <div className={compact?'team-breakdown compact':'team-breakdown'}>
   <div className="team-role-col">
    <div className="team-role-col-head">
     <h4>Offered roles</h4>
     <span>{offeredRoles.length}</span>
    </div>
    {offeredRoles.length?(
     <div className="team-role-items">
      {offeredRoles.map(item=>(
       <div className="team-role-pill offered" key={item.role}>
        <div>
         <b>{item.role}</b>
         {!compact&&item.holders?.length>0&&(
          <small>{item.holders.map(h=>h.username).join(', ')}</small>
         )}
        </div>
        <span className="star-mini">{item.count>1?`${item.count} members`:'Offered'}</span>
       </div>
      ))}
     </div>
    ):<p className="tiny-muted">No roles listed yet.</p>}
   </div>

   <div className="team-role-col">
    <div className="team-role-col-head">
     <h4>Required roles (open)</h4>
     <span>{requiredRoles.length}</span>
    </div>
    {requiredRoles.length?(
     <div className="team-role-items">
      {requiredRoles.map(item=>(
       <div className="team-role-pill required" key={item.role}>
        <div>
         <b>{item.role}</b>
         {!compact&&item.requestedBy?.length>0&&(
          <small>Needed by {item.requestedBy.join(', ')}</small>
         )}
        </div>
        <span className="star-mini"><StarIcon filled size={11}/> {item.minRating}★+</span>
       </div>
      ))}
     </div>
    ):<p className="tiny-muted">All required member roles are covered.</p>}
    {fulfilledRequiredRoles.length>0&&(
     <div className="fulfilled-row">
      <span className="fulfilled-label">Covered by team:</span>
      {fulfilledRequiredRoles.map(r=>(
       <span className="tag tag-covered" key={r.role}>{r.role} ✓</span>
      ))}
     </div>
    )}
   </div>

   <div className="team-role-col">
    <div className="team-role-col-head">
     <h4>Optional roles</h4>
     <span>{optionalRoles.length}</span>
    </div>
    {optionalRoles.length?(
     <div className="team-role-items">
      {optionalRoles.map(item=>(
       <div className="team-role-pill optional" key={item.role}>
        <div>
         <b>{item.role}</b>
         {!compact&&item.requestedBy?.length>0&&(
          <small>Nice-to-have ({item.requestedBy.join(', ')})</small>
         )}
        </div>
        <span className="star-mini"><StarIcon filled size={11}/> {item.minRating}★+</span>
       </div>
      ))}
     </div>
    ):<p className="tiny-muted">No open optional roles.</p>}
   </div>

   <div className="team-role-col">
    <div className="team-role-col-head">
     <h4>Prohibited roles</h4>
     <span>{prohibitedRoles.length}</span>
    </div>
    {prohibitedRoles.length?(
     <div className="tags">
      {(prohibitedDetails.length?prohibitedDetails:prohibitedRoles.map(role=>({role,by:[]}))).map(item=>(
       <span className="tag prohibited" key={item.role} title={item.by?.length?`Prohibited by ${item.by.join(', ')}`:undefined}>
        {item.role}
       </span>
      ))}
     </div>
    ):<p className="tiny-muted">No roles prohibited.</p>}
    {prohibitedRoles.length>0&&<p className="tiny-muted" style={{marginTop:6}}>Excluded regardless of skill level.</p>}
   </div>
  </div>
 );
}

function TeamCard({team,onOpenTeam,onOpenMember,onRequestJoin,onWithdrawJoin,busy}){
 const tp=team.teamProfile||computeTeamProfile(team.members||[]);
 const teamRating=getPublicTeamRating(tp,team.members||[]);
 const match=team.match||{};
 const isPending=team.joinRequestStatus==='voting';
 const fillsReq=Boolean(match.fillsRequired);
 const offeredHits=[...(match.matchedOfferedRequired||[]),...(match.matchedOfferedOptional||[])];
 return (
  <article className="panel team-card">
   <div className="team-card-head">
    <div className="team-card-title-wrap">
     <span className="team-emblem">{(team.name||'T').slice(0,2).toUpperCase()}</span>
     <div>
      <div className="team-title-row">
       <h3>{team.name}</h3>
       <span className={fillsReq?'match-type-badge required':'match-type-badge optional'}>
        {fillsReq?'Fills required role':'Fills optional role'}
       </span>
      </div>
      <div className="team-submeta">
       <span>{tp.memberCount} {tp.memberCount===1?'member':'members'}</span>
       <span>·</span>
       {teamRating.avgRating!==null
        ? <span className="inline-star"><StarIcon filled size={12}/> {teamRating.avgRating.toFixed(1)} avg{teamRating.newcomerCount>0?` (${teamRating.newcomerCount} newcomer${teamRating.newcomerCount===1?'':'s'})`:''}</span>
        : <NewcomerBadge title="No teammates on this crew have received ratings from 3 projects yet"/>}
       {team.created_at&&<><span>·</span><span>Formed {formatRelativeTime(team.created_at)}</span></>}
      </div>
     </div>
    </div>
   </div>

   <p className="team-idea-copy">{team.idea}</p>

   <div className="team-match-why">
    <div className="why-row">
     <b>You can fill</b>
     <div className="tags">
      {(match.matchedTeamRequired||[]).map(r=>(
       <span className="tag role-star-tag tag-req-hit" key={'mr-'+r.role}>
        {r.role} · your {r.userRating}★ (req {r.teamMin}★+)
       </span>
      ))}
      {(match.matchedTeamOptional||[]).map(r=>(
       <span className="tag role-star-tag tag-opt-hit" key={'mo-'+r.role}>
        {r.role} · your {r.userRating}★ (opt {r.teamMin}★+)
       </span>
      ))}
     </div>
    </div>
    <div className="why-row">
     <b>Team offers you</b>
     <div className="tags">
      {offeredHits.map(r=>(
       <span className="tag role-star-tag need" key={'of-'+r.role} title={r.neededMin?`Meets your ${r.neededMin}★+ preference`:undefined}>
        {r.role}{r.neededMin?` (fits ${r.neededMin}★+)`:''}
       </span>
      ))}
     </div>
    </div>
   </div>

   <div className="team-summary-strips">
    <div className="strip-line">
     <span className="strip-label">Offers</span>
     <div className="tags">
      {tp.offeredRoles.slice(0,5).map(r=>(
       <span className="tag role-star-tag" key={r.role}>{r.role}</span>
      ))}
      {tp.offeredRoles.length>5&&<span className="tag tag-more">+{tp.offeredRoles.length-5}</span>}
     </div>
    </div>
    {tp.requiredRoles.length>0&&(
     <div className="strip-line">
      <span className="strip-label">Needs</span>
      <div className="tags">
       {tp.requiredRoles.slice(0,4).map(r=>(
        <span className="tag need role-star-tag" key={r.role}>{r.role} {r.minRating}★+</span>
       ))}
       {tp.requiredRoles.length>4&&<span className="tag tag-more">+{tp.requiredRoles.length-4}</span>}
      </div>
     </div>
    )}
    {tp.optionalRoles.length>0&&(
     <div className="strip-line">
      <span className="strip-label">Optional</span>
      <div className="tags">
       {tp.optionalRoles.slice(0,4).map(r=>(
        <span className="tag optional role-star-tag" key={r.role}>{r.role} {r.minRating}★+</span>
       ))}
       {tp.optionalRoles.length>4&&<span className="tag tag-more">+{tp.optionalRoles.length-4}</span>}
      </div>
     </div>
    )}
    {tp.prohibitedRoles.length>0&&(
     <div className="strip-line">
      <span className="strip-label">Prohibits</span>
      <div className="tags">
       {tp.prohibitedRoles.slice(0,5).map(role=>(
        <span className="tag prohibited" key={role}>{role}</span>
       ))}
       {tp.prohibitedRoles.length>5&&<span className="tag tag-more">+{tp.prohibitedRoles.length-5}</span>}
      </div>
     </div>
    )}
   </div>

   <div className="team-roster-row">
    <span className="strip-label">Members</span>
    <div className="team-member-chips">
     {(team.members||[]).map(m=>(
      <button type="button" className="mini-member-chip" key={m.id} onClick={()=>onOpenMember(m)}>
       <UserAvatar person={m} className="mini-chip-avatar"/>
       <span>{m.username}</span>
       {isNewcomerProfile(m)&&<em className="mini-newcomer-dot" title="Newcomer">New</em>}
      </button>
     ))}
    </div>
   </div>

   <div className="person-foot team-card-foot">
    <button type="button" className="textbtn" onClick={()=>onOpenTeam(team)}>View full team</button>
    {isPending?(
     <div className="actions">
      <span className="tag need">Request pending</span>
      <button type="button" className="button ghost small" disabled={busy} onClick={()=>onWithdrawJoin(team)}>
       {busy?'Updating...':'Withdraw'}
      </button>
     </div>
    ):(
     <button type="button" className="button small" disabled={busy} onClick={()=>onRequestJoin(team)}>
      {busy?'Sending...':'Request to join'}
     </button>
    )}
   </div>
  </article>
 );
}

const PALETTES=[
 {id:'forest',label:'Forest',mode:'dark',desc:'Botanical slate & sage',themeColor:'#0f1512',swatches:['#0f1512','#3d8b65','#c9f36a']},
 {id:'sage',label:'Sage Paper',mode:'light',desc:'Soft moss & warm paper',themeColor:'#eef3ec',swatches:['#eef3ec','#2e6149','#bce86a']},
 {id:'sand',label:'Warm Sand',mode:'light',desc:'Parchment & terracotta',themeColor:'#f3ece1',swatches:['#f3ece1','#8c4d2e','#e5b972']},
 {id:'ocean',label:'Ocean Slate',mode:'dark',desc:'Deep navy & sea-glass',themeColor:'#0e151d',swatches:['#0e151d','#2d7da6','#7ae2cf']},
 {id:'dusk',label:'Dusk Plum',mode:'dark',desc:'Velvet plum & lavender',themeColor:'#15111a',swatches:['#15111a','#7c58a8','#e8b8d9']}
];
const PALETTE_BY_ID=Object.fromEntries(PALETTES.map(p=>[p.id,p]));

function getInitialTheme(){
 if(typeof window==='undefined')return 'forest';
 try{
  let saved=window.localStorage.getItem('pc-theme');
  if(saved==='dark')saved='forest';
  if(saved==='light')saved='sage';
  if(saved&&PALETTE_BY_ID[saved])return saved;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches?'sage':'forest';
 }catch{
  return 'forest';
 }
}

function ThemePicker({theme,onChange,className=''}){
 const [open,setOpen]=useState(false);
 const wrapRef=useRef(null);
 const active=PALETTE_BY_ID[theme]||PALETTES[0];

 useEffect(()=>{
  if(!open)return;
  const onDocClick=e=>{if(wrapRef.current&&!wrapRef.current.contains(e.target))setOpen(false);};
  const onKey=e=>{if(e.key==='Escape')setOpen(false);};
  document.addEventListener('mousedown',onDocClick);
  document.addEventListener('keydown',onKey);
  return ()=>{
   document.removeEventListener('mousedown',onDocClick);
   document.removeEventListener('keydown',onKey);
  };
 },[open]);

 return (
  <div className={`theme-picker ${className}`.trim()} ref={wrapRef}>
   <button
    type="button"
    className={`theme-toggle${open?' open':''}`}
    onClick={()=>setOpen(o=>!o)}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={`Change color palette (current: ${active.label})`}
    title="Choose color palette"
   >
    <span className="palette-dots" aria-hidden="true">
     {active.swatches.map((hex,i)=><i key={i} style={{backgroundColor:hex}}/>)}
    </span>
    <span>{active.label}</span>
    <svg className="theme-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
     <path d="M4 6l4 4 4-4"/>
    </svg>
   </button>
   {open&&(
    <div className="theme-menu" role="menu" aria-label="Color palettes">
     <div className="theme-menu-head">Choose palette</div>
     {PALETTES.map(p=>{
      const selected=p.id===active.id;
      return (
       <button
        key={p.id}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        className={`theme-option${selected?' active':''}`}
        onClick={()=>{onChange(p.id);setOpen(false);}}
       >
        <span className="theme-option-swatches" aria-hidden="true">
         {p.swatches.map((hex,i)=><i key={i} style={{backgroundColor:hex}}/>)}
        </span>
        <span className="theme-option-copy">
         <b>{p.label}</b>
         <small>{p.mode==='dark'?'Dark':'Light'} · {p.desc}</small>
        </span>
        {selected&&(
         <svg className="theme-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-7"/>
         </svg>
        )}
       </button>
      );
     })}
    </div>
   )}
  </div>
 );
}

function Modal({children,onClose}){
 return <div className="modalback" onMouseDown={e=>e.target===e.currentTarget&&onClose()}><div className="modal">{children}</div></div>;
}

export default function App(){
 const [theme,setTheme]=useState(getInitialTheme);
 useEffect(()=>{
  if(typeof document==='undefined')return;
  const info=PALETTE_BY_ID[theme]||PALETTES[0];
  document.documentElement.setAttribute('data-theme',info.id);
  document.documentElement.setAttribute('data-mode',info.mode);
  try{localStorage.setItem('pc-theme',info.id);}catch{}
  const meta=document.querySelector('meta[name="theme-color"]');
  if(meta)meta.setAttribute('content',info.themeColor);
 },[theme]);
 const [user,setUser]=useState(()=>normalizePerson(load('pc-user',null)));
 const [people,setPeople]=useState(()=>{
  const stored=load('pc-people',null);
  return Array.isArray(stored)&&stored.length?dedupeById(stored.map(normalizePerson)):SEED;
 });
 const [projects,setProjects]=useState(()=>sanitizeProjects(load('pc-projects',[])));
 const [inbox,setInbox]=useState(()=>load('pc-inbox',seedInvites));
 const [threads,setThreads]=useState(()=>load('pc-threads',[]));
 const [token,setAuthToken]=useState(null);
 const [refreshToken,setRefreshToken]=useState(null);
 const [expiresAt,setExpiresAt]=useState(null);
 const [view,setView]=useState(()=>{const p=load('pc-user',null);return p?(p.profileComplete?'suggestions':'profileSetup'):'auth'});
 const [authMode,setAuthMode]=useState('signup');
 const [username,setUsername]=useState('');
 const [email,setEmail]=useState('');
 const [password,setPassword]=useState('');
 const [authBusy,setAuthBusy]=useState(false);
 const [authFeedback,setAuthFeedback]=useState(null);
 const [draft,setDraft]=useState({about:'',skills:[],requirements:[],optionalRequirements:[],prohibitedRoles:[]});
 const [searchNeeds,setSearchNeeds]=useState([]);
 const [searchOptional,setSearchOptional]=useState([]);
 const [searchProhibited,setSearchProhibited]=useState([]);
 const [searchQuery,setSearchQuery]=useState('');
 const [searchMinRating,setSearchMinRating]=useState(0);
 const [searchSort,setSearchSort]=useState('match');
 const [searchMatchAll,setSearchMatchAll]=useState(false);
 const [filtersOpen,setFiltersOpen]=useState(true);
 const [serverAvailable,setServerAvailable]=useState(null);
 const [searchLoading,setSearchLoading]=useState(false);
 const [searchError,setSearchError]=useState('');
 const [inviteTab,setInviteTab]=useState('received');
 const [inviteFilter,setInviteFilter]=useState('all');
 const [invitesLoading,setInvitesLoading]=useState(false);
 const [inviteBusy,setInviteBusy]=useState(false);
 const [respondingId,setRespondingId]=useState(null);
 const [composeQuery,setComposeQuery]=useState('');
 const [modal,setModal]=useState('');
 const [selected,setSelected]=useState(null);
 const [idea,setIdea]=useState('');
 const [notice,setNotice]=useState('');
 const [selectedThread,setSelectedThread]=useState(null);
 const [message,setMessage]=useState('');
 const [ratingDraft,setRatingDraft]=useState({});
 const [ratingProject,setRatingProject]=useState(null);
 const [reportText,setReportText]=useState('');
 const [serverSuggestions,setServerSuggestions]=useState(null);
 const [serverSearchResult,setServerSearchResult]=useState(null);
 const [serverTeamSuggestions,setServerTeamSuggestions]=useState(null);
 const [teamsLoading,setTeamsLoading]=useState(false);
 const [teamsError,setTeamsError]=useState('');
 const [teamFilterMode,setTeamFilterMode]=useState('all');
 const [selectedTeam,setSelectedTeam]=useState(null);
 const [joinBusyId,setJoinBusyId]=useState(null);
 const [demoJoinRequests,setDemoJoinRequests]=useState(()=>load('pc-demo-team-reqs',[]));
 const [nominateQuery,setNominateQuery]=useState('');
 const [nominateHideConflicts,setNominateHideConflicts]=useState(true);
 const [nominateBusyId,setNominateBusyId]=useState(null);
 const [voteBusyId,setVoteBusyId]=useState(null);
 const [removingReqId,setRemovingReqId]=useState(null);
 const [projectMessagesById,setProjectMessagesById]=useState({});
 const [inviteMessagesById,setInviteMessagesById]=useState({});
 const [chatLoading,setChatLoading]=useState(false);
 const [chatSending,setChatSending]=useState(false);
 const [chatError,setChatError]=useState('');
 const [chatPersisted,setChatPersisted]=useState(null);
 const [inviteChatPersisted,setInviteChatPersisted]=useState(null);
 const [e2eeStatus,setE2eeStatus]=useState('locked');
 const [e2eeFingerprint,setE2eeFingerprint]=useState('');
 const [e2eeUnlockPassword,setE2eeUnlockPassword]=useState('');
 const [e2eeUnlockBusy,setE2eeUnlockBusy]=useState(false);
 const [e2eeUnlockError,setE2eeUnlockError]=useState('');
 const [roomE2eeMeta,setRoomE2eeMeta]=useState({});
 const [closeVoteBusy,setCloseVoteBusy]=useState(false);
 const [kickTarget,setKickTarget]=useState(null);
 const [kickReason,setKickReason]=useState('');
 const [kickBusyId,setKickBusyId]=useState(null);
 const [leaveBusy,setLeaveBusy]=useState(false);
 const [ratingBusy,setRatingBusy]=useState(false);
 const [historyLoading,setHistoryLoading]=useState(false);
 const [blockedIds,setBlockedIds]=useState(()=>load('pc-demo-blocks',[]).map(b=>b.id));
 const [blockedUsers,setBlockedUsers]=useState(()=>load('pc-demo-blocks',[]));
 const [blockBusyId,setBlockBusyId]=useState(null);
 const [blockConfirmTarget,setBlockConfirmTarget]=useState(null);
 const [pastTeammates,setPastTeammates]=useState([]);
 const [pastTeammatesLoading,setPastTeammatesLoading]=useState(false);
 const [directChats,setDirectChats]=useState([]);
 const [directMessagesById,setDirectMessagesById]=useState({});
 const [directChatPersisted,setDirectChatPersisted]=useState(null);
 const [projectRefreshing,setProjectRefreshing]=useState(false);
 const [continueTarget,setContinueTarget]=useState(null);
 const [continueBusy,setContinueBusy]=useState(false);
 const chatLogRef=useRef(null);
 const inlineChatLogRef=useRef(null);
 const activeProjectSnapshotRef=useRef(null);
 const handledClosedIdsRef=useRef(new Set());
 const e2eeKeysRef=useRef(null);
 const roomKeyCacheRef=useRef(new Map());
 const roomMetaCacheRef=useRef(new Map());
 const lastChatCountsRef=useRef({});
 const lastThreadKeyRef=useRef('');
 const projectSyncEpochRef=useRef(0);
 const currentProjSeqRef=useRef(0);
 const viewRef=useRef(view);
 useEffect(()=>{viewRef.current=view;},[view]);

 const notify=text=>{setNotice(text);setTimeout(()=>setNotice(''),3500)};

 const syncLocationHash=(targetView,{replace=false}={})=>{
  if(typeof window==='undefined')return;
  const slug=VIEW_HASH_MAP[targetView];
  if(!slug)return;
  const nextHash=`#/${slug}`;
  if(window.location.hash===nextHash)return;
  try{
   if(replace&&window.history?.replaceState){
    window.history.replaceState(null,'',nextHash);
   }else if(window.history?.pushState){
    window.history.pushState(null,'',nextHash);
   }else{
    window.location.hash=nextHash;
   }
  }catch{}
 };

 const navigateTo=(nextView,{replace=false}={})=>{
  let resolved=nextView;
  if(!user){
   resolved='auth';
  }else if(!user.profileComplete&&resolved!=='auth'){
   resolved='profileSetup';
  }else if(resolved==='project'&&!activeProject(user,projects)){
   resolved='suggestions';
  }else if(!WORKSPACE_VIEWS.has(resolved)&&resolved!=='auth'){
   resolved='suggestions';
  }
  const changed=viewRef.current!==resolved;
  setView(resolved);
  syncLocationHash(resolved,{replace});
  if(changed&&typeof window!=='undefined'){
   window.scrollTo({top:0,behavior:'auto'});
  }
 };

 const mapServerInvite=(raw,currentUser)=>{
  const senderProfile=raw.senderProfile?normalizePerson(raw.senderProfile):null;
  const recipientProfile=raw.recipientProfile?normalizePerson(raw.recipientProfile):null;
  const isSender=raw.sender_id===currentUser?.id;
  return {
   id:raw.id,
   senderId:raw.sender_id,
   sender:senderProfile?.username||raw.sender?.username||(isSender?currentUser?.username:'Member'),
   senderProfile,
   recipientId:raw.recipient_id,
   recipient:recipientProfile?.username||raw.recipient?.username||(!isSender?currentUser?.username:'Member'),
   recipientProfile,
   idea:raw.idea||'',
   source:raw.source||'search',
   projectId:raw.project_id||null,
   approvedProposal:Boolean(raw.approvedProposal),
   status:raw.status||'pending',
   createdAt:raw.created_at||null,
   respondedAt:raw.responded_at||null
  };
 };

 const loadInvites=async(activeToken=token,activeUser=user,silent=false)=>{
  if(!activeToken||!activeUser)return;
  if(!silent)setInvitesLoading(true);
  try{
   const [ins,outs]=await Promise.all([
    api('/invites',{token:activeToken}),
    api('/invites/sent',{token:activeToken})
   ]);
   const merged=new Map();
   [...(ins||[]),...(outs||[])].forEach(raw=>{
    const mapped=mapServerInvite(raw,activeUser);
    merged.set(mapped.id,mapped);
   });
   const list=[...merged.values()].sort((a,b)=>new Date(b.createdAt||0).getTime()-new Date(a.createdAt||0).getTime());
   setInbox(list);
  }catch(err){
   if(!silent)notify(err.message||'Could not load invitations.');
  }finally{
   if(!silent)setInvitesLoading(false);
  }
 };

 const loadAvailablePeople=async(activeToken=token,silent=false,options={})=>{
  if(!activeToken)return;
  if(!silent)setSearchLoading(true);
  setSearchError('');
  try{
   const params=new URLSearchParams();
   if(options.includeTeamFit)params.set('includeTeamFit','1');
   const qs=params.toString();
   const rows=await api(`/people/search${qs?`?${qs}`:''}`,{token:activeToken});
   setServerAvailable((rows||[]).map(normalizePerson));
  }catch(err){
   setSearchError(err.message||'Could not load available members.');
  }finally{
   if(!silent)setSearchLoading(false);
  }
 };

 const loadFilteredSearch=async(activeToken=token,silent=false)=>{
  if(!activeToken)return;
  if(!silent)setSearchLoading(true);
  setSearchError('');
  try{
   const params=new URLSearchParams();
   params.set('meta','1');
   if(searchQuery.trim())params.set('q',searchQuery.trim());
   if(searchMinRating>0)params.set('minProfileRating',String(searchMinRating));
   if(searchNeeds.length)params.set('required',JSON.stringify(searchNeeds));
   if(searchOptional.length)params.set('optional',JSON.stringify(searchOptional));
   if(searchProhibited.length)params.set('exclude',JSON.stringify(searchProhibited));
   if(searchMatchAll)params.set('matchAll','1');
   if(searchSort)params.set('sort',searchSort);
   const data=await api(`/people/search?${params.toString()}`,{token:activeToken});
   if(Array.isArray(data)){
    setServerSearchResult({rows:data.map(normalizePerson),totalAvailable:data.length,excludedByProhibited:0});
   }else{
    setServerSearchResult({
     rows:(data?.rows||[]).map(normalizePerson),
     totalAvailable:Number(data?.totalAvailable||0),
     excludedByProhibited:Number(data?.excludedByProhibited||0)
    });
   }
  }catch(err){
   setSearchError(err.message||'Could not search available members.');
  }finally{
   if(!silent)setSearchLoading(false);
  }
 };

 const openInvites=(tab='received')=>{
  setInviteTab(tab);
  setInviteFilter('all');
  navigateTo('invites');
  if(token)loadInvites(token,user);
 };

 const openProfileEditor=source=>{
  setDraft({
   about:source?.about||'',
   skills:normalizeOwnSkills(source?.skills),
   requirements:normalizeRequirements(source?.requirements),
   optionalRequirements:normalizeRequirements(source?.optionalRequirements),
   prohibitedRoles:normalizeProhibited(source?.prohibitedRoles)
  });
  setView('profileSetup');
  syncLocationHash('profileSetup');
  if(typeof window!=='undefined')window.scrollTo({top:0,behavior:'auto'});
 };

 const clearE2EEState=()=>{
  e2eeKeysRef.current=null;
  roomKeyCacheRef.current.clear();
  roomMetaCacheRef.current.clear();
  setE2eeStatus('locked');
  setE2eeFingerprint('');
  setE2eeUnlockPassword('');
  setE2eeUnlockError('');
  setRoomE2eeMeta({});
 };

 const initializeE2EEForAccount=async({activeToken,userId,rawPassword})=>{
  if(!activeToken||!userId||!rawPassword)return;
  try{
   const existing=await api('/me/chat-key',{token:activeToken});
   if(existing?.publicKey&&existing?.wrappedPrivateKey){
    try{
     const {privateKey}=await unwrapPrivateKeyWithPassword(existing.wrappedPrivateKey,rawPassword,userId);
     const fp=existing.fingerprint||await computeKeyFingerprint(existing.publicKey);
     e2eeKeysRef.current={userId,publicKey:existing.publicKey,privateKey,fingerprint:fp,wrappedPrivateKey:existing.wrappedPrivateKey};
     setE2eeFingerprint(fp);
     setE2eeStatus('ready');
     setE2eeUnlockError('');
     return;
    }catch{
     e2eeKeysRef.current={userId,publicKey:existing.publicKey,privateKey:null,fingerprint:existing.fingerprint||'',wrappedPrivateKey:existing.wrappedPrivateKey};
     setE2eeFingerprint(existing.fingerprint||'');
     setE2eeStatus('needs_unlock');
     return;
    }
   }
   const pair=await generateIdentityKeypair();
   const wrappedPrivateKey=await wrapPrivateKeyWithPassword(pair.privateKeyJwk,rawPassword,userId);
   const saved=await api('/me/chat-key',{
    method:'PUT',
    token:activeToken,
    body:{publicKey:pair.publicKey,wrappedPrivateKey}
   });
   const fp=saved?.fingerprint||await computeKeyFingerprint(pair.publicKey);
   e2eeKeysRef.current={userId,publicKey:pair.publicKey,privateKey:pair.privateKey,fingerprint:fp,wrappedPrivateKey};
   setE2eeFingerprint(fp);
   setE2eeStatus('ready');
   setE2eeUnlockError('');
  }catch{
   setE2eeStatus('needs_unlock');
  }
 };

 const unlockWithPassphrase=async e=>{
  e.preventDefault();
  if(!token||!user?.id||!e2eeUnlockPassword)return;
  setE2eeUnlockBusy(true);
  setE2eeUnlockError('');
  try{
   let bundle=e2eeKeysRef.current?.wrappedPrivateKey;
   let pub=e2eeKeysRef.current?.publicKey;
   let fp=e2eeKeysRef.current?.fingerprint||'';
   if(!bundle||!pub){
    const existing=await api('/me/chat-key',{token});
    bundle=existing?.wrappedPrivateKey;
    pub=existing?.publicKey;
    fp=existing?.fingerprint||'';
   }
   if(!bundle||!pub){
    const pair=await generateIdentityKeypair();
    const wrappedPrivateKey=await wrapPrivateKeyWithPassword(pair.privateKeyJwk,e2eeUnlockPassword,user.id);
    const saved=await api('/me/chat-key',{method:'PUT',token,body:{publicKey:pair.publicKey,wrappedPrivateKey}});
    const nextFp=saved?.fingerprint||await computeKeyFingerprint(pair.publicKey);
    e2eeKeysRef.current={userId:user.id,publicKey:pair.publicKey,privateKey:pair.privateKey,fingerprint:nextFp,wrappedPrivateKey};
    setE2eeFingerprint(nextFp);
    setE2eeStatus('ready');
    setE2eeUnlockPassword('');
    notify('End-to-end encryption unlocked.');
    return;
   }
   const {privateKey}=await unwrapPrivateKeyWithPassword(bundle,e2eeUnlockPassword,user.id);
   const resolvedFp=fp||await computeKeyFingerprint(pub);
   e2eeKeysRef.current={userId:user.id,publicKey:pub,privateKey,fingerprint:resolvedFp,wrappedPrivateKey:bundle};
   setE2eeFingerprint(resolvedFp);
   setE2eeStatus('ready');
   setE2eeUnlockPassword('');
   roomKeyCacheRef.current.clear();
   notify('Encrypted chat key unlocked.');
  }catch{
   setE2eeUnlockError('Passphrase did not unlock your saved key. Try again or reset your chat key.');
  }finally{
   setE2eeUnlockBusy(false);
  }
 };

 const resetChatKeyWithPassphrase=async()=>{
  if(!token||!user?.id||!e2eeUnlockPassword.trim())return setE2eeUnlockError('Enter your current account password above to rotate your chat key.');
  setE2eeUnlockBusy(true);
  setE2eeUnlockError('');
  try{
   const pair=await generateIdentityKeypair();
   const wrappedPrivateKey=await wrapPrivateKeyWithPassword(pair.privateKeyJwk,e2eeUnlockPassword,user.id);
   const saved=await api('/me/chat-key',{method:'PUT',token,body:{publicKey:pair.publicKey,wrappedPrivateKey}});
   const nextFp=saved?.fingerprint||await computeKeyFingerprint(pair.publicKey);
   e2eeKeysRef.current={userId:user.id,publicKey:pair.publicKey,privateKey:pair.privateKey,fingerprint:nextFp,wrappedPrivateKey};
   roomKeyCacheRef.current.clear();
   setE2eeFingerprint(nextFp);
   setE2eeStatus('ready');
   setE2eeUnlockPassword('');
   notify('Generated a fresh end-to-end encryption key for new messages.');
  }catch(err){
   setE2eeUnlockError(err.message||'Could not reset encryption key.');
  }finally{
   setE2eeUnlockBusy(false);
  }
 };

 const ensureRoomKeys=async(roomType,roomId,activeToken=token,{forceRefresh=false,needKeyVersions=[]}={})=>{
  const cacheKey=`${roomType}:${roomId}`;
  let keysByVersion=roomKeyCacheRef.current.get(cacheKey);
  if(!keysByVersion){
   keysByVersion=new Map();
   roomKeyCacheRef.current.set(cacheKey,keysByVersion);
  }
  if(!activeToken){
   if(!keysByVersion.has(1)){
    const rk=await generateRoomKey();
    keysByVersion.set(1,rk);
   }
   setRoomE2eeMeta(prev=>({
    ...prev,
    [cacheKey]:{keyVersion:1,missingPublicKeyNames:[],ready:true}
   }));
   return {keysByVersion,writeKeyVersion:1,writeKey:keysByVersion.get(1),missingPublicKeyNames:[]};
  }

  const missingNeeded=needKeyVersions.some(v=>Number.isInteger(v)&&!keysByVersion.has(v));
  let bundle=roomMetaCacheRef.current.get(cacheKey);
  if(!bundle||forceRefresh||missingNeeded){
   bundle=await api(`/chat-keys/${roomType}/${roomId}`,{token:activeToken});
   roomMetaCacheRef.current.set(cacheKey,bundle);
  }

  const myIdentity=e2eeKeysRef.current;
  if(myIdentity?.privateKey&&Array.isArray(bundle?.myKeys)){
   for(const entry of bundle.myKeys){
    const kv=Number(entry.keyVersion||1);
    if(keysByVersion.has(kv))continue;
    try{
     const unwrapped=await unwrapRoomKeyFromEnvelope({
      wrappedEntry:entry,
      myPrivateKey:myIdentity.privateKey,
      roomType,
      roomId
     });
     keysByVersion.set(kv,unwrapped);
    }catch{}
   }
  }

  const targetKv=Math.max(
   Number(bundle?.highestKeyVersion||0),
   Number(bundle?.minRequiredKeyVersion||1),
   1
  );
  const participants=Array.isArray(bundle?.participants)?bundle.participants:[];
  const missingPublicKeyNames=participants
   .filter(p=>!p.publicKey)
   .map(p=>p.username||'Member');

  if(myIdentity?.privateKey&&myIdentity?.publicKey){
   let roomKeyForWrite=keysByVersion.get(targetKv)||null;
   let shouldCreateAndDistribute=false;
   if(!roomKeyForWrite&&targetKv>=Number(bundle?.minRequiredKeyVersion||1)){
    // Create room key when none exists at targetKv (first chat message OR post-departure rotation epoch)
    const anyoneHasTarget=Object.values(bundle?.participantKeyVersions||{}).some(list=>Array.isArray(list)&&list.includes(targetKv));
    if(!anyoneHasTarget){
     roomKeyForWrite=await generateRoomKey();
     keysByVersion.set(targetKv,roomKeyForWrite);
     shouldCreateAndDistribute=true;
    }
   }

   if(roomKeyForWrite){
    const keyVersionsByUser=bundle?.participantKeyVersions||{};
    const needRecipients=participants.filter(p=>{
     if(!p.publicKey)return false;
     if(shouldCreateAndDistribute)return true;
     const existing=keyVersionsByUser[p.userId]||[];
     return !existing.includes(targetKv);
    });
    if(needRecipients.length){
     const entries=[];
     for(const recipient of needRecipients){
      try{
       const wrapped=await wrapRoomKeyForRecipient({
        roomKey:roomKeyForWrite,
        myPrivateKey:myIdentity.privateKey,
        myPublicKey:myIdentity.publicKey,
        recipientPublicKey:recipient.publicKey,
        roomType,
        roomId,
        keyVersion:targetKv
       });
       entries.push({recipientId:recipient.userId,...wrapped});
      }catch{}
     }
     if(entries.length){
      await api(`/chat-keys/${roomType}/${roomId}/share`,{
       method:'POST',
       token:activeToken,
       body:{entries}
      }).catch(()=>{});
      const updatedBundle=await api(`/chat-keys/${roomType}/${roomId}`,{token:activeToken}).catch(()=>null);
      if(updatedBundle)roomMetaCacheRef.current.set(cacheKey,updatedBundle);
     }
    }
   }
  }

  setRoomE2eeMeta(prev=>{
   const prevMeta=prev[cacheKey];
   const nextReady=Boolean(keysByVersion.get(targetKv));
   if(
    prevMeta&&
    prevMeta.keyVersion===targetKv&&
    prevMeta.ready===nextReady&&
    prevMeta.missingPublicKeyNames.join(',')===missingPublicKeyNames.join(',')
   ){
    return prev;
   }
   return {
    ...prev,
    [cacheKey]:{keyVersion:targetKv,missingPublicKeyNames,ready:nextReady}
   };
  });

  return {
   keysByVersion,
   writeKeyVersion:targetKv,
   writeKey:keysByVersion.get(targetKv)||null,
   missingPublicKeyNames
  };
 };

 const decryptRoomMessagesList=async(rows,roomType,roomId,keysByVersion)=>{
  const list=Array.isArray(rows)?rows:[];
  const out=[];
  for(const row of list){
   if(row.kind==='system'){
    out.push({...row,encrypted:false,decrypted:false});
    continue;
   }
   const env=parseE2EEEnvelope(row.body);
   if(!env){
    out.push({...row,encrypted:false,decrypted:true});
    continue;
   }
   const dec=await decryptRoomMessage({
    envelopeBody:row.body,
    roomKeysByVersion:keysByVersion,
    roomType,
    roomId
   });
   if(dec.ok){
    out.push({...row,body:dec.text,encrypted:true,decrypted:true,keyVersion:dec.keyVersion});
   }else{
    out.push({
     ...row,
     body:'🔒 Encrypted message — waiting for key exchange or key unlock.',
     encrypted:true,
     decrypted:false,
     decryptError:dec.errorCode
    });
   }
  }
  return out;
 };

 const applySession=(result,messageText)=>{
  const normalized=normalizePerson(result.profile);
  safeRemoveItem('pc-user');
  clearE2EEState();
  setAuthToken(result.token);
  setToken(result.token);
  setRefreshToken(result.refreshToken||null);
  setExpiresAt(result.expiresAt||null);
  setUser(normalized);
  setInbox([]);
  setProjects([]);
  setThreads([]);
  setSelectedThread(null);
  setProjectMessagesById({});
  setInviteMessagesById({});
  setChatError('');
  setChatPersisted(null);
  setInviteChatPersisted(null);
  setServerAvailable(null);
  setServerSearchResult(null);
  setServerSuggestions(null);
  setServerTeamSuggestions(null);
  setSelectedTeam(null);
  setKickTarget(null);
  setKickReason('');
  setRatingProject(null);
  setRatingDraft({});
  setBlockedIds([]);
  setBlockedUsers([]);
  setBlockConfirmTarget(null);
  setPastTeammates([]);
  setDirectChats([]);
  setDirectMessagesById({});
  setDirectChatPersisted(null);
  setContinueTarget(null);
  activeProjectSnapshotRef.current=null;
  handledClosedIdsRef.current=new Set();
  projectSyncEpochRef.current+=1;
  currentProjSeqRef.current+=1;
  setDraft({
   about:normalized.about||'',
   skills:normalizeOwnSkills(normalized.skills),
   requirements:normalized.requirements||[],
   optionalRequirements:normalized.optionalRequirements||[],
   prohibitedRoles:normalized.prohibitedRoles||[]
  });
  setPassword('');
  setAuthFeedback(null);
  const nextView=normalized.profileComplete?'suggestions':'profileSetup';
  setView(nextView);
  syncLocationHash(nextView,{replace:true});
  if(typeof window!=='undefined')window.scrollTo({top:0,behavior:'auto'});
  if(messageText)notify(messageText);
 };

 useEffect(()=>{if(user&&!token)persist('pc-user',user);else safeRemoveItem('pc-user')},[user,token]);
 useEffect(()=>{if(!token)persist('pc-people',people)},[people,token]);
 useEffect(()=>{if(!token)persist('pc-projects',projects)},[projects,token]);
 useEffect(()=>{if(!token)persist('pc-inbox',inbox)},[inbox,token]);
 useEffect(()=>{if(!token)persist('pc-threads',threads)},[threads,token]);
 useEffect(()=>{if(!token)persist('pc-demo-blocks',blockedUsers)},[blockedUsers,token]);

 useEffect(()=>{
  if(!token||!refreshToken||!expiresAt)return;
  const msUntilRefresh=Math.max(15000,(expiresAt*1000)-Date.now()-60000);
  const timer=setTimeout(async()=>{
   try{
    const refreshed=await api('/auth/refresh',{method:'POST',body:{refreshToken}});
    setAuthToken(refreshed.token);
    setToken(refreshed.token);
    setRefreshToken(refreshed.refreshToken||refreshToken);
    setExpiresAt(refreshed.expiresAt||null);
   }catch{}
  },msUntilRefresh);
  return()=>clearTimeout(timer);
 },[token,refreshToken,expiresAt]);

 const normalizeTeamMembers=rawMembers=>(rawMembers||[]).map(m=>{
  const tenure={
   joinedAt:m?.joinedAt??m?.joined_at??null,
   leftAt:m?.leftAt??m?.left_at??null,
   leftReason:m?.leftReason??m?.left_reason??null,
   overlapStart:m?.overlapStart??null,
   overlapEnd:m?.overlapEnd??null,
   overlapDurationMs:m?.overlapDurationMs??0
  };
  if(m?.skills||m?.username){
   return {...normalizePerson(m),...tenure};
  }
  const profile=m?.profiles||{};
  const fallback=people.find(x=>x.id===m?.profile_id)||{};
  return {
   ...normalizePerson({
    ...fallback,
    id:m?.profile_id||profile.id,
    username:profile.username||fallback.username||'Member',
    rating:Number(profile.rating||fallback.rating||0),
    completedProjects:profile.completed_projects??fallback.completedProjects??0
   }),
   ...tenure
  };
 }).filter(Boolean);

 const normalizeUniqueTeamMembers=rawMembers=>dedupeById(normalizeTeamMembers(rawMembers));

 const normalizeHistoryProject=raw=>{
  if(!raw)return null;
  const members=normalizeUniqueTeamMembers(raw.members);
  const allMembers=normalizeUniqueTeamMembers(raw.allMembers?.length?raw.allMembers:raw.members);
  const ratableMembers=normalizeUniqueTeamMembers(raw.ratableMembers||[]);
  const nonOverlappingMembers=normalizeUniqueTeamMembers(raw.nonOverlappingMembers||[]);
  return {
   ...raw,
   members,
   allMembers,
   teamProfile:raw.teamProfile||computeTeamProfile(members),
   ratableMembers,
   nonOverlappingMembers,
   myRatings:raw.myRatings||{},
   myMembership:raw.myMembership||null,
   leftMemberIds:raw.leftMemberIds||allMembers.filter(m=>Boolean(m.leftAt)).map(m=>m.id),
   pendingRatingCount:raw.pendingRatingCount??ratableMembers.filter(t=>!(raw.myRatings||{})[t.id]).length
  };
 };

 const loadProjectHistory=async(activeToken=token,silent=false)=>{
  if(!activeToken)return [];
  if(!silent)setHistoryLoading(true);
  try{
   const data=await api('/projects/history',{token:activeToken});
   const list=(data?.projects||[]).map(normalizeHistoryProject).filter(Boolean);
   setProjects(prev=>{
    const prevById=new Map(prev.map(p=>[p.id,p]));
    return list.map(item=>{
     const old=prevById.get(item.id);
     if(item.status==='active'&&!item.myMembership?.leftAt&&old){
      return {
       ...item,
       joinRequests:old.joinRequests||[],
       votes:old.votes||{},
       closeVote:old.closeVote||item.closeVote,
       kickProposals:old.kickProposals||item.kickProposals||[],
       kickThreshold:old.kickThreshold||item.kickThreshold
      };
     }
     return item;
    });
   });
   return list;
  }catch{
   return [];
  }finally{
   if(!silent)setHistoryLoading(false);
  }
 };

 const openRatingsForProject=proj=>{
  if(!proj)return;
  const prefill={};
  for(const [rid,score] of Object.entries(proj.myRatings||{})){
   if(score)prefill[rid]=String(score);
  }
  setRatingProject(proj);
  setRatingDraft(prefill);
  setModal('ratings');
 };

 const handleRemoteProjectEnded=async(prevSnapshot,activeToken=token)=>{
  if(!prevSnapshot?.id||!activeToken)return;
  if(handledClosedIdsRef.current.has(prevSnapshot.id))return;
  handledClosedIdsRef.current.add(prevSnapshot.id);
  activeProjectSnapshotRef.current=null;
  projectSyncEpochRef.current+=1;

  // Immediately drop active status locally so UI switches out right away
  setProjects(prev=>prev.map(p=>p.id===prevSnapshot.id?{...p,status:p.status==='active'?'completed':p.status,leftMemberIds:[...new Set([...(p.leftMemberIds||[]),user?.id].filter(Boolean))]}:p));
  setModal(curr=>['nominate','kick','leaveConfirm','invite'].includes(curr)?'':curr);
  setKickTarget(null);

  const [historyList,freshMe]=await Promise.all([
   loadProjectHistory(activeToken,true),
   api('/me',{token:activeToken}).catch(()=>null)
  ]);
  if(freshMe)setUser(normalizePerson(freshMe));
  const ended=historyList.find(p=>p.id===prevSnapshot.id)||null;
  const label=ended?.name||prevSnapshot.name||'Your project';
  const wasKicked=ended?.myMembership?.leftReason==='kicked';

  if(wasKicked){
   setThreads(prev=>prev.filter(t=>t.projectId!==prevSnapshot.id&&t.id!=='chat-'+prevSnapshot.id));
   setSelectedThread(curr=>curr==='chat-'+prevSnapshot.id?null:curr);
  }else if(ended){
   setThreads(prev=>prev.map(t=>(t.projectId===ended.id||t.id==='chat-'+ended.id)?{...t,projectStatus:ended.status,members:(ended.allMembers||ended.members||[]).filter(m=>m.leftReason!=='kicked')}:t));
  }

  if(viewRef.current==='project'||(wasKicked&&viewRef.current==='messages')){
   setView('projects');
   syncLocationHash('projects',{replace:true});
  }
  if(wasKicked){
   notify(`You were removed from "${label}" by a 3/5 majority team vote.`);
  }else if(ended?.status==='dissolved'){
   notify(`"${label}" was dissolved by team vote. You can still message the group or continue together.`);
  }else{
   notify(`"${label}" was completed by unanimous team vote! You can still message the group or continue together.`);
  }

  if(ended&&(ended.ratableMembers||[]).some(t=>!(ended.myRatings||{})[t.id])){
   openRatingsForProject(ended);
  }
  loadTeamSuggestions(activeToken,true);
  loadPastTeammates(activeToken,true);
 };

 const loadCurrentProject=async(activeToken=token,{manual=false}={})=>{
  if(!activeToken)return null;
  if(manual){
   setProjectRefreshing(true);
   projectSyncEpochRef.current+=1;
  }
  const startEpoch=projectSyncEpochRef.current;
  const seq=++currentProjSeqRef.current;
  try{
   const raw=await api('/projects/current',{token:activeToken});
   if(startEpoch!==projectSyncEpochRef.current||seq!==currentProjSeqRef.current){
    return null;
   }
   if(!raw){
    const prev=activeProjectSnapshotRef.current;
    if(prev?.id){
     await handleRemoteProjectEnded(prev,activeToken);
    }
    return null;
   }
   if(activeProjectSnapshotRef.current?.id&&activeProjectSnapshotRef.current.id!==raw.id){
    handledClosedIdsRef.current.delete(raw.id);
   }
   activeProjectSnapshotRef.current={id:raw.id,name:raw.name};
   const members=normalizeUniqueTeamMembers(raw.members);
   const allMembers=normalizeUniqueTeamMembers(raw.allMembers?.length?raw.allMembers:raw.members);
   const ratableMembers=normalizeUniqueTeamMembers(raw.ratableMembers||[]);
   const nonOverlappingMembers=normalizeUniqueTeamMembers(raw.nonOverlappingMembers||[]);
   const teamProfile=raw.teamProfile||computeTeamProfile(members);
   let joinRequests=[];
   let votes={};
   try{
    const rows=await api('/projects/'+raw.id+'/join-requests',{token:activeToken});
    joinRequests=(rows||[]).map(r=>{
     const cand=r.candidateProfile
      ? normalizePerson(r.candidateProfile)
      : normalizePerson({
         id:r.candidate_id,
         username:r.candidate?.username||'Member',
         rating:Number(r.candidate?.rating||0),
         completedProjects:r.candidate?.completed_projects||0,
         skills:[],
         requirements:[]
        });
     return {id:r.id,origin:r.origin||'applicant',person:cand,teamFit:r.teamFit||null};
    });
    votes=Object.fromEntries((rows||[]).map(r=>[r.id,Object.fromEntries((r.votes||[]).map(v=>[v.voter_id,v.approve]))]));
   }catch{}
   if(startEpoch!==projectSyncEpochRef.current||seq!==currentProjSeqRef.current){
    return null;
   }
   const active={
    ...raw,
    name:raw.name,
    idea:raw.idea,
    status:raw.status,
    members,
    allMembers,
    teamProfile,
    ratableMembers,
    nonOverlappingMembers,
    myRatings:raw.myRatings||{},
    myMembership:raw.myMembership||null,
    leftMemberIds:allMembers.filter(m=>Boolean(m.leftAt)).map(m=>m.id),
    pendingRatingCount:ratableMembers.filter(t=>!(raw.myRatings||{})[t.id]).length,
    closeVote:raw.closeVote||evaluateCloseVotes({},members.map(m=>m.id)),
    kickProposals:Array.isArray(raw.kickProposals)?raw.kickProposals:[],
    kickThreshold:raw.kickThreshold||kickVoteThreshold(members.length),
    joinRequests,
    votes
   };
   setProjects(prev=>[active,...prev.filter(x=>x.id!==active.id)]);
   setThreads(prev=>{
    const chatId='chat-'+active.id;
    const existing=prev.find(t=>t.id===chatId||t.projectId===active.id);
    if(existing){
     return prev.map(t=>(t.id===existing.id?{...t,id:chatId,projectId:active.id,projectStatus:active.status,name:active.name,idea:active.idea,members}:t));
    }
    return [{id:chatId,projectId:active.id,projectStatus:active.status,kind:'project',name:active.name,members,idea:active.idea,messages:[]},...prev];
   });
   if(manual)notify('Project workspace refreshed.');
   return active;
  }catch{
   return null;
  }finally{
   if(manual)setProjectRefreshing(false);
  }
 };

 const loadProjectMessages=async(projectId,activeToken=token,silent=false)=>{
  if(!projectId||!activeToken)return;
  if(!silent)setChatLoading(true);
  try{
   const data=await api('/projects/'+projectId+'/messages?limit=150',{token:activeToken});
   if(data?.projectStatus&&data.projectStatus!=='active'&&activeProjectSnapshotRef.current?.id===projectId){
    await handleRemoteProjectEnded(activeProjectSnapshotRef.current,activeToken);
    return;
   }
   const rawList=Array.isArray(data?.messages)?data.messages:[];
   const kvs=[...new Set(rawList.map(m=>parseE2EEEnvelope(m.body)?.kv).filter(Boolean))];
   const {keysByVersion}=await ensureRoomKeys('project',projectId,activeToken,{
    forceRefresh:!silent,
    needKeyVersions:kvs
   });
   const list=await decryptRoomMessagesList(rawList,'project',projectId,keysByVersion);
   setProjectMessagesById(prev=>({...prev,[projectId]:list}));
   if(typeof data?.persisted==='boolean')setChatPersisted(data.persisted);
   setChatError('');
  }catch(err){
   if(err?.status===403&&activeProjectSnapshotRef.current?.id===projectId){
    await handleRemoteProjectEnded(activeProjectSnapshotRef.current,activeToken);
    return;
   }
   if(!silent)setChatError(err.message||'Could not load project messages.');
  }finally{
   if(!silent)setChatLoading(false);
  }
 };

 const loadInviteMessages=async(inviteId,activeToken=token,silent=false)=>{
  if(!inviteId||!activeToken)return;
  if(!silent)setChatLoading(true);
  try{
   const data=await api('/invites/'+inviteId+'/messages?limit=150',{token:activeToken});
   const rawList=Array.isArray(data?.messages)?data.messages:[];
   const kvs=[...new Set(rawList.map(m=>parseE2EEEnvelope(m.body)?.kv).filter(Boolean))];
   const {keysByVersion}=await ensureRoomKeys('invite',inviteId,activeToken,{
    forceRefresh:!silent,
    needKeyVersions:kvs
   });
   const list=await decryptRoomMessagesList(rawList,'invite',inviteId,keysByVersion);
   setInviteMessagesById(prev=>({...prev,[inviteId]:list}));
   if(typeof data?.persisted==='boolean')setInviteChatPersisted(data.persisted);
   setChatError('');
  }catch(err){
   if(!silent)setChatError(err.message||'Could not load conversation messages.');
  }finally{
   if(!silent)setChatLoading(false);
  }
 };

 const loadBlocks=async(activeToken=token)=>{
  if(!activeToken)return;
  try{
   const data=await api('/blocks',{token:activeToken});
   setBlockedIds(Array.isArray(data?.blockedIds)?data.blockedIds:[]);
   setBlockedUsers(Array.isArray(data?.blockedUsers)?data.blockedUsers.map(normalizePerson):[]);
  }catch{}
 };

 const loadPastTeammates=async(activeToken=token,silent=false)=>{
  if(!activeToken)return;
  if(!silent)setPastTeammatesLoading(true);
  try{
   const data=await api('/past-teammates',{token:activeToken});
   setPastTeammates(Array.isArray(data?.teammates)?data.teammates.map(t=>({...normalizePerson(t),busyOnProject:Boolean(t.busyOnProject),sharedProjects:t.sharedProjects||[],directConversationId:t.directConversationId||null})):[]);
  }catch{}finally{
   if(!silent)setPastTeammatesLoading(false);
  }
 };

 const loadDirectChats=async(activeToken=token)=>{
  if(!activeToken)return;
  try{
   const data=await api('/direct-chats',{token:activeToken});
   const list=Array.isArray(data?.conversations)?data.conversations.map(c=>({...c,partner:normalizePerson(c.partner)})):[];
   setDirectChats(list);
  }catch{}
 };

 const loadDirectMessages=async(convId,activeToken=token,silent=false)=>{
  if(!convId||!activeToken)return;
  if(!silent)setChatLoading(true);
  try{
   const data=await api('/direct-chats/'+convId+'/messages?limit=150',{token:activeToken});
   const rawList=Array.isArray(data?.messages)?data.messages:[];
   const kvs=[...new Set(rawList.map(m=>parseE2EEEnvelope(m.body)?.kv).filter(Boolean))];
   const {keysByVersion}=await ensureRoomKeys('direct',convId,activeToken,{
    forceRefresh:!silent,
    needKeyVersions:kvs
   });
   const list=await decryptRoomMessagesList(rawList,'direct',convId,keysByVersion);
   setDirectMessagesById(prev=>({...prev,[convId]:list}));
   if(typeof data?.persisted==='boolean')setDirectChatPersisted(data.persisted);
   setChatError('');
  }catch(err){
   if(!silent)setChatError(err.message||'Could not load teammate chat messages.');
  }finally{
   if(!silent)setChatLoading(false);
  }
 };

 const openBlockConfirm=person=>{
  if(!person||person.id===user?.id)return;
  setBlockConfirmTarget(normalizePerson(person));
  setModal('blockConfirm');
 };

 const blockUser=async target=>{
  const person=normalizePerson(target);
  if(!person?.id||person.id===user?.id||blockBusyId)return;
  setBlockBusyId(person.id);
  try{
   let blockedEntry=person;
   if(token){
    const res=await api('/blocks',{method:'POST',token,body:{blockedId:person.id}});
    if(res?.blockedUser)blockedEntry=normalizePerson(res.blockedUser);
   }
   const nowIso=new Date().toISOString();
   setBlockedIds(prev=>prev.includes(person.id)?prev:[...prev,person.id]);
   setBlockedUsers(prev=>[{...blockedEntry,blockedAt:nowIso},...prev.filter(x=>x.id!==person.id)]);
   setInbox(prev=>prev.map(inv=>{
    const involves=(inv.senderId===person.id&&inv.recipientId===user.id)||(inv.recipientId===person.id&&inv.senderId===user.id);
    return involves&&(inv.status==='pending'||inv.status==='chat_only')?{...inv,status:'passed',respondedAt:nowIso}:inv;
   }));
   setThreads(prev=>prev.filter(t=>!((t.kind==='direct'||t.kind==='chat-only')&&t.members?.some(m=>m.id===person.id))));
   setDirectChats(prev=>prev.filter(c=>c.partnerId!==person.id&&c.partner?.id!==person.id));
   setPastTeammates(prev=>prev.filter(p=>p.id!==person.id));
   setServerSuggestions(prev=>Array.isArray(prev)?prev.filter(p=>p.id!==person.id):prev);
   setServerAvailable(prev=>Array.isArray(prev)?prev.filter(p=>p.id!==person.id):prev);
   setServerSearchResult(prev=>prev?{...prev,rows:(prev.rows||[]).filter(p=>p.id!==person.id)}:prev);
   setSelectedThread(curr=>{
    if(!curr)return null;
    const t=threads.find(x=>x.id===curr);
    if(t&&(t.kind==='direct'||t.kind==='chat-only')&&t.members?.some(m=>m.id===person.id))return null;
    return curr;
   });
   if(token){
    loadTeamSuggestions(token,true);
    loadPastTeammates(token,true);
    loadInvites(token,user,true);
   }
   setBlockConfirmTarget(null);
   setModal('');
   notify(`${person.username} has been blocked.`);
  }catch(err){
   notify(err.message||'Could not block this user.');
  }finally{
   setBlockBusyId(null);
  }
 };

 const unblockUser=async(userId,username='Member')=>{
  if(!userId||blockBusyId)return;
  setBlockBusyId(userId);
  try{
   if(token){
    await api('/blocks/'+userId,{method:'DELETE',token});
   }
   setBlockedIds(prev=>prev.filter(id=>id!==userId));
   setBlockedUsers(prev=>prev.filter(u=>u.id!==userId));
   if(token){
    loadAvailablePeople(token,true);
    loadTeamSuggestions(token,true);
    loadPastTeammates(token,true);
    loadDirectChats(token);
    if(viewRef.current==='search')loadFilteredSearch(token,true);
    if(viewRef.current==='suggestions'&&!project){
     api('/people/suggestions',{token}).then(rows=>setServerSuggestions((rows||[]).map(normalizePerson))).catch(()=>{});
    }
   }
   notify(`${username} has been unblocked.`);
  }catch(err){
   notify(err.message||'Could not unblock this user.');
  }finally{
   setBlockBusyId(null);
  }
 };

 const loadTeamSuggestions=async(activeToken=token,silent=false)=>{
  if(!activeToken)return;
  if(!silent)setTeamsLoading(true);
  setTeamsError('');
  try{
   const data=await api('/teams/suggestions',{token:activeToken});
   const teams=(data?.teams||[]).map(t=>{
    const members=normalizeTeamMembers(t.members);
    return {
     ...t,
     members,
     teamProfile:t.teamProfile||computeTeamProfile(members)
    };
   });
   setServerTeamSuggestions({teams,stats:data?.stats||null});
  }catch(err){
   setTeamsError(err.message||'Could not load team suggestions.');
  }finally{
   if(!silent)setTeamsLoading(false);
  }
 };

 useEffect(()=>{if(!token)persist('pc-demo-team-reqs',demoJoinRequests)},[demoJoinRequests,token]);

 useEffect(()=>{
  if(!token||!user)return;
  loadBlocks(token);
  loadInvites(token,user,true);
  loadProjectHistory(token,true).then(()=>loadCurrentProject(token));
  loadPastTeammates(token,true);
  loadDirectChats(token);
  if(user.profileComplete){
   loadTeamSuggestions(token,true);
  }
 },[token,user?.id]);

 const blockedIdSet=useMemo(()=>new Set(blockedIds),[blockedIds]);
 const project=user?activeProject(user,projects):null;
 const available=people.filter(p=>p.id!==user?.id&&!blockedIdSet.has(p.id)&&!activeProject(p,projects));
 const activeAvailablePool=token?(serverAvailable||[]).filter(p=>!blockedIdSet.has(p.id)):available;
 const suggestions=useMemo(()=>available
  .filter(p=>
   !hasProhibited(user?.prohibitedRoles,p.skills)&&
   !hasProhibited(p.prohibitedRoles,user?.skills)&&
   exact(user?.requirements||[],p.skills)&&
   exact(p.requirements||[],user?.skills||[])
  )
  .map(p=>({
   ...p,
   coverage:matches(user?.requirements||[],p.skills),
   optionalMatched:matches(user?.optionalRequirements||[],p.skills),
   mutualOptionalCount:matches(user?.optionalRequirements||[],p.skills)+matches(p.optionalRequirements||[],user?.skills||[])
  }))
  .sort((a,b)=>b.mutualOptionalCount-a.mutualOptionalCount||byRating(a,b)),[available,user]);

 const roleFilterCount=searchNeeds.length+searchOptional.length+searchProhibited.length;
 const hasSearchFilters=roleFilterCount>0||Boolean(searchQuery.trim())||searchMinRating>0;

 const searchStats=useMemo(()=>{
  if(token&&serverSearchResult){
   const filteredRows=(serverSearchResult.rows||[]).filter(p=>!blockedIdSet.has(p.id));
   return {...serverSearchResult,rows:filteredRows};
  }
  const q=searchQuery.trim().toLowerCase();
  const base=activeAvailablePool;
  let excludedByProhibited=0;
  const rows=[];
  for(const p of base){
   const matchesText=!q||
    p.username.toLowerCase().includes(q)||
    (p.about||'').toLowerCase().includes(q)||
    (p.skills||[]).some(s=>s.role.toLowerCase().includes(q))||
    (p.requirements||[]).some(r=>r.role.toLowerCase().includes(q));
   if(!matchesText)continue;
   if(searchMinRating>0&&numericRating(p)<searchMinRating)continue;
   const coverage=matches(searchNeeds,p.skills);
   const optionalMatched=matches(searchOptional,p.skills);
   if(searchNeeds.length){
    const passesReq=searchMatchAll?coverage===searchNeeds.length:coverage>0;
    if(!passesReq)continue;
   }
   if(hasProhibited(searchProhibited,p.skills)){
    excludedByProhibited+=1;
    continue;
   }
   rows.push({...p,coverage,optionalMatched});
  }
  rows.sort((a,b)=>{
   if(searchSort==='rating')return byRating(a,b)||a.username.localeCompare(b.username);
   if(searchSort==='projects')return (b.completedProjects||0)-(a.completedProjects||0)||byRating(a,b);
   if(searchSort==='name')return a.username.localeCompare(b.username);
   return (b.coverage-a.coverage)||(b.optionalMatched-a.optionalMatched)||byRating(a,b)||a.username.localeCompare(b.username);
  });
  return {rows,totalAvailable:base.length,excludedByProhibited};
 },[token,serverSearchResult,activeAvailablePool,blockedIdSet,searchQuery,searchMinRating,searchNeeds,searchOptional,searchProhibited,searchMatchAll,searchSort]);

 const searched=searchStats.rows;

 const receivedInvites=useMemo(
  ()=>inbox.filter(i=>i.recipientId===user?.id&&!blockedIdSet.has(i.senderId)).sort((a,b)=>new Date(b.createdAt||0).getTime()-new Date(a.createdAt||0).getTime()),
  [inbox,user?.id,blockedIdSet]
 );
 const sentInvites=useMemo(
  ()=>inbox.filter(i=>i.senderId===user?.id&&!blockedIdSet.has(i.recipientId)).sort((a,b)=>new Date(b.createdAt||0).getTime()-new Date(a.createdAt||0).getTime()),
  [inbox,user?.id,blockedIdSet]
 );
 const pendingReceivedCount=useMemo(()=>receivedInvites.filter(i=>i.status==='pending').length,[receivedInvites]);
 const pendingSentCount=useMemo(()=>sentInvites.filter(i=>i.status==='pending').length,[sentInvites]);
 const acceptedInviteCount=useMemo(()=>inbox.filter(i=>(i.senderId===user?.id||i.recipientId===user?.id)&&!blockedIdSet.has(i.senderId===user?.id?i.recipientId:i.senderId)&&i.status==='accepted').length,[inbox,user?.id,blockedIdSet]);
 const chatOnlyInviteCount=useMemo(()=>inbox.filter(i=>(i.senderId===user?.id||i.recipientId===user?.id)&&!blockedIdSet.has(i.senderId===user?.id?i.recipientId:i.senderId)&&i.status==='chat_only').length,[inbox,user?.id,blockedIdSet]);

 const demoPastTeammates=useMemo(()=>{
  if(token||!user)return [];
  const map=new Map();
  for(const p of projects){
   const roster=(p.allMembers?.length?p.allMembers:(p.members||[]));
   const myMem=roster.find(m=>m.id===user.id);
   if(!myMem||myMem.leftReason==='kicked'||p.myMembership?.leftReason==='kicked')continue;
   for(const m of roster){
    if(!m?.id||m.id===user.id||m.leftReason==='kicked'||blockedIdSet.has(m.id))continue;
    const prev=map.get(m.id)||{...normalizePerson(m),sharedProjects:[]};
    if(!prev.sharedProjects.some(sp=>sp.id===p.id)){
     prev.sharedProjects.push({
      id:p.id,
      name:p.name,
      status:p.status,
      createdAt:p.created_at||(p.createdAt?new Date(p.createdAt).toISOString():null),
      completedAt:p.completed_at||null
     });
    }
    map.set(m.id,prev);
   }
  }
  return [...map.values()]
   .map(tm=>({
    ...tm,
    busyOnProject:Boolean(activeProject(tm,projects)),
    directConversationId:'demo-'+tm.id
   }))
   .sort((a,b)=>a.username.localeCompare(b.username));
 },[token,user,projects,blockedIdSet]);

 const displayedPastTeammates=useMemo(
  ()=>token?pastTeammates.filter(p=>!blockedIdSet.has(p.id)):demoPastTeammates,
  [token,pastTeammates,demoPastTeammates,blockedIdSet]
 );

 const getInviteStateForPerson=personId=>{
  if(!personId||!user)return null;
  if(sentInvites.some(i=>i.recipientId===personId&&i.status==='pending'))return 'sent';
  if(receivedInvites.some(i=>i.senderId===personId&&i.status==='pending'))return 'received';
  return null;
 };

 const personById=id=>{
  if(!id)return null;
  if(id===user?.id)return user;
  const fromServer=(serverSearchResult?.rows||[]).find(p=>p.id===id)||(serverAvailable||[]).find(p=>p.id===id)||(serverSuggestions||[]).find(p=>p.id===id);
  if(fromServer)return fromServer;
  const fromInvite=inbox.find(i=>i.senderId===id&&i.senderProfile)?.senderProfile||inbox.find(i=>i.recipientId===id&&i.recipientProfile)?.recipientProfile;
  if(fromInvite)return fromInvite;
  return people.find(p=>p.id===id)||null;
 };

 const startDemo=async()=>{
  setAuthToken(null);
  setToken(null);
  setRefreshToken(null);
  setExpiresAt(null);
  clearE2EEState();
  const storedPeople=load('pc-people',null);
  setPeople(Array.isArray(storedPeople)&&storedPeople.length?dedupeById(storedPeople.map(normalizePerson)):SEED);
  setProjects(sanitizeProjects(load('pc-projects',[])));
  setInbox(load('pc-inbox',seedInvites));
  setThreads(load('pc-threads',[]));
  setDemoJoinRequests(load('pc-demo-team-reqs',[]));
  const storedBlocks=load('pc-demo-blocks',[]);
  setBlockedUsers(storedBlocks);
  setBlockedIds(storedBlocks.map(b=>b.id));
  setPastTeammates([]);
  setDirectChats([]);
  setDirectMessagesById({});
  setDirectChatPersisted(null);
  setContinueTarget(null);
  setBlockConfirmTarget(null);
  setServerTeamSuggestions(null);
  const p=demoUser();
  setUser(p);
  setDraft({about:'',skills:[],requirements:[],optionalRequirements:[],prohibitedRoles:[]});
  try{
   const pair=await generateIdentityKeypair();
   const fp=await computeKeyFingerprint(pair.publicKey);
   e2eeKeysRef.current={userId:p.id,publicKey:pair.publicKey,privateKey:pair.privateKey,fingerprint:fp};
   setE2eeFingerprint(fp);
   setE2eeStatus('demo');
  }catch{
   setE2eeStatus('demo');
  }
  setView('profileSetup');
  syncLocationHash('profileSetup',{replace:true});
  notify('Demo profile ready. Add your roles and self-assessed ratings to continue.');
 };

 const switchAuthMode=next=>{setAuthMode(next);setAuthFeedback(null);};

 const authenticate=async e=>{
  e.preventDefault();
  setAuthFeedback(null);
  const cleanEmail=email.trim().toLowerCase();
  if(!cleanEmail||!cleanEmail.includes('@')){setAuthFeedback({kind:'error',text:'Enter a valid email address.'});return;}
  if(authMode==='signup'){
   const cleanName=username.trim();
   if(!/^[\p{L}\p{N}_.-]{3,24}$/u.test(cleanName)){setAuthFeedback({kind:'error',text:'Choose a 3–24 character username (letters, numbers, _ . -).'});return;}
   if(password.length<10){setAuthFeedback({kind:'error',text:'Use a password with at least 10 characters.'});return;}
  }else if(!password){
   setAuthFeedback({kind:'error',text:'Enter your password.'});return;
  }
  setAuthBusy(true);
  const rawPassword=password;
  try{
   const endpoint=authMode==='signup'?'/auth/register':'/auth/login';
   const payload=authMode==='signup'?{username:username.trim(),email:cleanEmail,password:rawPassword}:{email:cleanEmail,password:rawPassword};
   const result=await api(endpoint,{method:'POST',body:payload});
   if(result.token&&result.profile){
    applySession(result,authMode==='signup'?'Account created. Set up your roles and ratings.':'Signed in.');
    initializeE2EEForAccount({activeToken:result.token,userId:result.profile.id,rawPassword});
   }else{
    setAuthMode('login');
    setPassword('');
    setAuthFeedback({kind:'success',text:result.message||'Account created! Sign in to continue.'});
   }
  }catch(err){
   setAuthFeedback({kind:'error',text:err.message||'Could not complete sign-in.'});
  }finally{
   setAuthBusy(false);
  }
 };

 const signOut=async()=>{
  if(token){try{await api('/auth/logout',{method:'POST',token});}catch{}}
  clearE2EEState();
  setUser(null);
  setToken(null);
  setAuthToken(null);
  setRefreshToken(null);
  setExpiresAt(null);
  setServerSuggestions(null);
  setServerTeamSuggestions(null);
  setSelectedTeam(null);
  setServerAvailable(null);
  setServerSearchResult(null);
  setThreads([]);
  setSelectedThread(null);
  setProjectMessagesById({});
  setInviteMessagesById({});
  setDirectChats([]);
  setDirectMessagesById({});
  setDirectChatPersisted(null);
  setPastTeammates([]);
  setBlockedIds([]);
  setBlockedUsers([]);
  setContinueTarget(null);
  setBlockConfirmTarget(null);
  setChatError('');
  setChatPersisted(null);
  setInviteChatPersisted(null);
  setKickTarget(null);
  setKickReason('');
  setRatingProject(null);
  setRatingDraft({});
  activeProjectSnapshotRef.current=null;
  handledClosedIdsRef.current=new Set();
  projectSyncEpochRef.current+=1;
  currentProjSeqRef.current+=1;
  setMessage('');
  setPassword('');
  setAuthFeedback(null);
  setAuthMode('login');
  setView('auth');
  syncLocationHash('auth',{replace:true});
 };

 const applyAvatarUpdate=updatedRaw=>{
  const updated=normalizePerson(updatedRaw);
  if(!updated)return;
  setUser(updated);
  setPeople(prev=>prev.some(p=>p.id===updated.id)?prev.map(p=>p.id===updated.id?updated:p):prev);
  setProjects(prev=>prev.map(p=>{
   const hasMember=p.members?.some(m=>m.id===updated.id)||p.allMembers?.some(m=>m.id===updated.id);
   if(!hasMember)return p;
   const nextMembers=dedupeById((p.members||[]).map(m=>m.id===updated.id?{...m,avatar_url:updated.avatar_url}:m));
   const nextAllMembers=dedupeById((p.allMembers||[]).map(m=>m.id===updated.id?{...m,avatar_url:updated.avatar_url}:m));
   return {
    ...p,
    members:nextMembers,
    allMembers:nextAllMembers.length?nextAllMembers:p.allMembers,
    teamProfile:computeTeamProfile(nextMembers)
   };
  }));
  setThreads(prev=>prev.map(t=>({
   ...t,
   members:(t.members||[]).map(m=>m.id===updated.id?{...m,avatar_url:updated.avatar_url}:m)
  })));
  setProjectMessagesById(prev=>{
   const next={};
   for(const [pid,msgs] of Object.entries(prev)){
    next[pid]=(msgs||[]).map(msg=>msg.senderId===updated.id?{...msg,senderAvatarUrl:updated.avatar_url,avatar_url:updated.avatar_url}:msg);
   }
   return next;
  });
  if(token&&project?.id){
   loadCurrentProject(token);
  }
 };

 const saveProfile=async()=>{
  const skills=normalizeOwnSkills(draft.skills);
  const prohibitedRoles=normalizeProhibited(draft.prohibitedRoles);
  const blockedSet=new Set(prohibitedRoles.map(r=>r.toLowerCase()));
  const requirements=normalizeRequirements(draft.requirements).filter(r=>!blockedSet.has(r.role.toLowerCase()));
  const reqSet=new Set(requirements.map(r=>r.role.toLowerCase()));
  const optionalRequirements=normalizeRequirements(draft.optionalRequirements).filter(r=>!blockedSet.has(r.role.toLowerCase())&&!reqSet.has(r.role.toLowerCase()));
  if(!skills.length)return notify('Add at least one role to your profile.');
  const payload={about:draft.about||'',skills,requirements,optionalRequirements,prohibitedRoles};
  const skillAvg=averageSkillRating(skills)??0;
  let updated={...user,...payload,profileComplete:true,rating:isNewcomerProfile(user)?skillAvg:user.rating};
  if(token){
   try{
    updated=normalizePerson(await api('/me/profile',{method:'PUT',token,body:payload}));
   }catch(err){
    return notify(err.message||'Could not save profile.');
   }
  }
  setUser(updated);
  setPeople(prev=>prev.some(p=>p.id===updated.id)?prev.map(p=>p.id===updated.id?updated:p):prev);
  setProjects(prev=>prev.map(p=>{
   if(!p.members?.some(m=>m.id===updated.id))return p;
   const nextMembers=dedupeById(p.members.map(m=>m.id===updated.id?updated:m));
   return {...p,members:nextMembers,teamProfile:computeTeamProfile(nextMembers)};
  }));
  if(token){
   loadCurrentProject(token);
   loadTeamSuggestions(token,true);
  }
  navigateTo('suggestions');
  notify(isNewcomerProfile(updated)
   ? `Profile saved. Your self-assessed average (${shownRating(updated)}★) is used privately for matching while others see a Newcomer tag until 3 rated projects.`
   : 'Profile saved.');
 };

 useEffect(()=>{
  if(view==='suggestions'&&token&&!project){
   api('/people/suggestions',{token})
    .then(rows=>setServerSuggestions((rows||[]).map(normalizePerson)))
    .catch(()=>setServerSuggestions(null));
  }
 },[view,token,project]);

 useEffect(()=>{
  if(token&&(modal==='composeInvite'||modal==='nominate')){
   loadAvailablePeople(token,false,{includeTeamFit:modal==='nominate'});
  }
 },[token,modal]);

 useEffect(()=>{
  if(!token||view!=='search')return;
  const delay=searchQuery.trim()?180:0;
  const timer=setTimeout(()=>{
   loadFilteredSearch(token);
  },delay);
  return ()=>clearTimeout(timer);
 },[token,view,searchQuery,searchMinRating,searchNeeds,searchOptional,searchProhibited,searchMatchAll,searchSort]);

 useEffect(()=>{
  if(token&&view==='invites'&&user){
   loadInvites(token,user);
  }
 },[token,view]);

 useEffect(()=>{
  if(token&&view==='teams'&&user?.profileComplete){
   loadTeamSuggestions(token);
  }
 },[token,view,user?.profileComplete,project?.id]);

 useEffect(()=>{
  if(token&&view==='project'){
   loadCurrentProject(token);
  }
 },[token,view]);

 // Keep browser Back / Forward synced with workspace views cleanly
 useEffect(()=>{
  syncLocationHash(view,{replace:true});
  const onHashChange=()=>{
   const target=parseHashView();
   if(!target)return;
   if(!user){setView('auth');return;}
   if(!user.profileComplete){setView('profileSetup');return;}
   if(target==='project'&&!activeProject(user,projects)){setView('suggestions');return;}
   if(WORKSPACE_VIEWS.has(target)&&viewRef.current!==target){
    setView(target);
    window.scrollTo({top:0,behavior:'auto'});
   }
  };
  window.addEventListener('hashchange',onHashChange);
  return()=>window.removeEventListener('hashchange',onHashChange);
 },[user?.id,user?.profileComplete,projects]);

 // Automatically sync "Chat first" invite threads for both sender and recipient
 useEffect(()=>{
  if(!user)return;
  setThreads(prev=>{
   const chatFirstInvites=inbox.filter(i=>i.status==='chat_only'&&(i.senderId===user.id||i.recipientId===user.id));
   const activeInviteIds=new Set(chatFirstInvites.map(i=>i.id));
   let changed=false;
   const next=[];
   for(const t of prev){
    if(t.kind==='chat-only'&&t.inviteId){
     if(!activeInviteIds.has(t.inviteId)){
      changed=true;
      continue;
     }
    }
    next.push(t);
   }
   for(const inv of chatFirstInvites){
    const threadId='invite-'+inv.id;
    const isSender=inv.senderId===user.id;
    const partnerId=isSender?inv.recipientId:inv.senderId;
    const partner=(isSender?inv.recipientProfile:inv.senderProfile)||personById(partnerId)||{id:partnerId,username:(isSender?inv.recipient:inv.sender)||'Member',rating:0,completedProjects:0,skills:[],requirements:[]};
    const existingIdx=next.findIndex(t=>t.id===threadId||t.inviteId===inv.id);
    if(existingIdx>=0){
     const existing=next[existingIdx];
     if(existing.id!==threadId||existing.idea!==inv.idea||existing.inviteStatus!==inv.status||existing.members?.[1]?.username!==partner.username){
      next[existingIdx]={...existing,id:threadId,inviteId:inv.id,kind:'chat-only',members:[user,partner],idea:inv.idea,inviteStatus:inv.status,isRecipient:!isSender,projectId:inv.projectId||null};
      changed=true;
     }
    }else{
     next.push({
      id:threadId,
      inviteId:inv.id,
      kind:'chat-only',
      members:[user,partner],
      idea:inv.idea,
      inviteStatus:inv.status,
      isRecipient:!isSender,
      projectId:inv.projectId||null,
      messages:[]
     });
     changed=true;
    }
   }
   return changed?next:prev;
  });
 },[inbox,user?.id]);

 // Re-decrypt cached room messages once identity private key unlocks
 useEffect(()=>{
  if(!token||e2eeStatus!=='ready')return;
  if(project?.id)loadProjectMessages(project.id,token,true);
  const sel=threads.find(t=>t.id===selectedThread);
  if(sel?.kind==='project'&&sel.projectId&&sel.projectId!==project?.id){
   loadProjectMessages(sel.projectId,token,true);
  }else if(sel?.kind==='chat-only'&&sel.inviteId){
   loadInviteMessages(sel.inviteId,token,true);
  }else if(sel?.kind==='direct'&&sel.conversationId){
   loadDirectMessages(sel.conversationId,token,true);
  }
 },[e2eeStatus,token]);

 // Keep all non-kicked project threads (active AND closed completed/dissolved) synced in threads
 useEffect(()=>{
  if(!user)return;
  setThreads(prev=>{
   const validProjects=projects.filter(p=>{
    if(p.myMembership?.leftReason==='kicked')return false;
    const roster=p.allMembers?.length?p.allMembers:(p.members||[]);
    const myRow=roster.find(m=>m.id===user.id);
    if(myRow?.leftReason==='kicked')return false;
    return true;
   });
   const validIds=new Set(validProjects.map(p=>p.id));
   let changed=false;
   const next=[];
   for(const t of prev){
    if(t.kind==='project'&&t.projectId&&!validIds.has(t.projectId)){
     changed=true;
     continue;
    }
    next.push(t);
   }
   for(const p of validProjects){
    const chatId='chat-'+p.id;
    const roster=p.status==='active'
     ? (p.members||[])
     : (p.allMembers?.length?p.allMembers:(p.members||[])).filter(m=>m.leftReason!=='kicked');
    const existingIdx=next.findIndex(t=>t.id===chatId||t.projectId===p.id);
    if(existingIdx>=0){
     const existing=next[existingIdx];
     if(
      existing.id!==chatId||
      existing.name!==p.name||
      existing.projectStatus!==p.status||
      (existing.members?.length||0)!==roster.length
     ){
      next[existingIdx]={...existing,id:chatId,projectId:p.id,projectStatus:p.status,name:p.name,idea:p.idea,members:roster};
      changed=true;
     }
    }else{
     next.push({
      id:chatId,
      projectId:p.id,
      projectStatus:p.status,
      kind:'project',
      name:p.name,
      members:roster,
      idea:p.idea,
      messages:p.status==='active'
       ? [{id:'sys-welcome-'+p.id,kind:'system',senderName:'ProjectCrew',from:'ProjectCrew',body:'Your active project chat is ready. Messages are end-to-end encrypted.',text:'Your active project chat is ready. Messages are end-to-end encrypted.',createdAt:new Date().toISOString()}]
       : []
     });
     changed=true;
    }
   }
   return changed?next:prev;
  });
  if(project&&view==='messages'&&(!selectedThread||!threads.some(t=>t.id===selectedThread))){
   setSelectedThread('chat-'+project.id);
  }
 },[projects,project?.id,user?.id,view,selectedThread]);

 // Sync live 1-on-1 teammate direct conversations & drop blocked threads
 useEffect(()=>{
  if(!user)return;
  setThreads(prev=>{
   let changed=false;
   const next=[];
   for(const t of prev){
    if((t.kind==='direct'||t.kind==='chat-only')&&t.members?.some(m=>m.id!==user.id&&blockedIdSet.has(m.id))){
     changed=true;
     continue;
    }
    next.push(t);
   }
   if(token){
    for(const conv of directChats){
     const partnerId=conv.partnerId||conv.partner?.id;
     if(!partnerId||blockedIdSet.has(partnerId))continue;
     const tid='direct-'+conv.id;
     const partner=conv.partner||{id:partnerId,username:'Teammate',skills:[],requirements:[]};
     const idx=next.findIndex(t=>t.id===tid||t.conversationId===conv.id);
     if(idx>=0){
      const existing=next[idx];
      if(existing.id!==tid||existing.members?.[1]?.username!==partner.username){
       next[idx]={...existing,id:tid,conversationId:conv.id,kind:'direct',members:[user,partner],sharedProjects:conv.sharedProjects||[]};
       changed=true;
      }
     }else{
      next.push({id:tid,conversationId:conv.id,kind:'direct',members:[user,partner],sharedProjects:conv.sharedProjects||[],messages:[]});
      changed=true;
     }
    }
   }
   return changed?next:prev;
  });
 },[directChats,blockedIds,token,user?.id]);

 useEffect(()=>{
  if(token&&view==='projects'){
   loadProjectHistory(token);
   loadPastTeammates(token);
  }
 },[token,view]);

 useEffect(()=>{
  if(token&&view==='messages'){
   loadDirectChats(token);
  }
 },[token,view]);

 // Poll live active or historical project chat messages while viewing Messages or My project
 const polledProjectChatId=useMemo(()=>{
  if(view==='project'&&project?.id)return project.id;
  if(view==='messages'){
   const t=threads.find(x=>x.id===selectedThread)||threads[0]||null;
   if(t?.kind==='project'&&t.projectId)return t.projectId;
  }
  return null;
 },[view,project?.id,threads,selectedThread]);

 useEffect(()=>{
  if(!token||!polledProjectChatId)return;
  loadProjectMessages(polledProjectChatId,token,false);
  const timer=setInterval(()=>loadProjectMessages(polledProjectChatId,token,true),2500);
  return()=>clearInterval(timer);
 },[token,polledProjectChatId]);

 // Poll live invite chat-first messages & invite status while viewing a chat-only thread
 const activeInviteThreadId=useMemo(()=>{
  if(view!=='messages')return null;
  const t=threads.find(x=>x.id===selectedThread)||threads[0]||null;
  return t?.kind==='chat-only'&&t?.inviteId?t.inviteId:null;
 },[view,threads,selectedThread]);

 useEffect(()=>{
  if(!token||!activeInviteThreadId)return;
  loadInviteMessages(activeInviteThreadId,token,false);
  const timer=setInterval(()=>{
   loadInviteMessages(activeInviteThreadId,token,true);
   loadInvites(token,user,true);
  },2500);
  return()=>clearInterval(timer);
 },[token,activeInviteThreadId]);

 // Poll live 1-on-1 teammate direct chat messages while viewing a direct thread
 const activeDirectThreadId=useMemo(()=>{
  if(view!=='messages')return null;
  const t=threads.find(x=>x.id===selectedThread)||threads[0]||null;
  return t?.kind==='direct'&&t?.conversationId?t.conversationId:null;
 },[view,threads,selectedThread]);

 useEffect(()=>{
  if(!token||!activeDirectThreadId)return;
  loadDirectMessages(activeDirectThreadId,token,false);
  const timer=setInterval(()=>loadDirectMessages(activeDirectThreadId,token,true),2500);
  return()=>clearInterval(timer);
 },[token,activeDirectThreadId]);

 // Global real-time sync while on an active project so closure, kick votes, finish votes, and join votes update everyone immediately
 useEffect(()=>{
  if(!token||!project?.id)return;
  activeProjectSnapshotRef.current={id:project.id,name:project.name};
  const timer=setInterval(()=>loadCurrentProject(token),2500);
  return()=>clearInterval(timer);
 },[token,project?.id]);

 const demoTeamResult=useMemo(()=>{
  if(token||!user)return {teams:[],stats:null};
  if(project){
   return {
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
   };
  }
  const pool=[
   ...SEED_TEAMS,
   ...projects.filter(p=>p.status==='active'&&!p.members?.some(m=>m.id===user.id))
  ].filter(team=>!(team.members||[]).some(m=>blockedIdSet.has(m.id)));
  const stats={
   onActiveProject:false,
   totalActiveTeams:pool.length,
   matchedCount:0,
   hiddenByTeamProhibited:0,
   hiddenByUserProhibitsRequired:0,
   hiddenByUserProhibitsOffered:0,
   hiddenByNoMutualFit:0
  };
  const matched=[];
  for(const raw of pool){
   const members=(raw.members||[]).map(normalizePerson);
   const teamProfile=computeTeamProfile(members);
   const result=evaluateTeamMatch(user,teamProfile);
   if(!result.eligible){
    if(result.reason==='team_prohibits_user_role')stats.hiddenByTeamProhibited+=1;
    else if(result.reason==='user_prohibits_team_required')stats.hiddenByUserProhibitsRequired+=1;
    else if(result.reason==='user_prohibits_team_offered')stats.hiddenByUserProhibitsOffered+=1;
    else stats.hiddenByNoMutualFit+=1;
    continue;
   }
   matched.push({
    ...raw,
    members,
    teamProfile,
    match:result,
    joinRequestStatus:demoJoinRequests.includes(raw.id)?'voting':null
   });
  }
  matched.sort(compareTeamSuggestions);
  stats.matchedCount=matched.length;
  return {teams:matched,stats};
 },[token,user,project,projects,demoJoinRequests,blockedIdSet]);

 const teamSuggestionsData=token?(serverTeamSuggestions||{teams:[],stats:null}):demoTeamResult;
 const allSuggestedTeams=teamSuggestionsData.teams||[];
 const teamMatchStats=teamSuggestionsData.stats;
 const filteredSuggestedTeams=useMemo(()=>{
  if(teamFilterMode==='required')return allSuggestedTeams.filter(t=>t.match?.fillsRequired);
  if(teamFilterMode==='optional')return allSuggestedTeams.filter(t=>!t.match?.fillsRequired);
  return allSuggestedTeams;
 },[allSuggestedTeams,teamFilterMode]);

 const openTeamModal=team=>{
  if(!team)return;
  setSelectedTeam(team);
  setModal('team');
 };

 const requestJoinTeam=async team=>{
  if(!team?.id)return;
  setJoinBusyId(team.id);
  try{
   if(token){
    const jr=await api('/projects/'+team.id+'/join-requests',{method:'POST',token,body:{}});
    setServerTeamSuggestions(prev=>prev?{
     ...prev,
     teams:prev.teams.map(t=>t.id===team.id?{...t,joinRequestStatus:'voting',joinRequestId:jr.id}:t)
    }:prev);
    if(selectedTeam?.id===team.id){
     setSelectedTeam(t=>t?{...t,joinRequestStatus:'voting',joinRequestId:jr.id}:t);
    }
   }else{
    setDemoJoinRequests(prev=>prev.includes(team.id)?prev:[...prev,team.id]);
    if(selectedTeam?.id===team.id){
     setSelectedTeam(t=>t?{...t,joinRequestStatus:'voting'}:t);
    }
   }
   notify(`Join request sent to ${team.name}. Current members will vote.`);
  }catch(err){
   notify(err.message||'Could not send join request.');
  }finally{
   setJoinBusyId(null);
  }
 };

 const withdrawJoinRequest=async team=>{
  if(!team?.id)return;
  setJoinBusyId(team.id);
  try{
   if(token){
    await api('/projects/'+team.id+'/join-requests/me',{method:'DELETE',token});
    setServerTeamSuggestions(prev=>prev?{
     ...prev,
     teams:prev.teams.map(t=>t.id===team.id?{...t,joinRequestStatus:null,joinRequestId:null}:t)
    }:prev);
    if(selectedTeam?.id===team.id){
     setSelectedTeam(t=>t?{...t,joinRequestStatus:null,joinRequestId:null}:t);
    }
   }else{
    setDemoJoinRequests(prev=>prev.filter(id=>id!==team.id));
    if(selectedTeam?.id===team.id){
     setSelectedTeam(t=>t?{...t,joinRequestStatus:null}:t);
    }
   }
   notify(`Withdrew join request for ${team.name}.`);
  }catch(err){
   notify(err.message||'Could not withdraw join request.');
  }finally{
   setJoinBusyId(null);
  }
 };

 const applyProfileFiltersToSearch=()=>{
  if(!user)return;
  setSearchNeeds(normalizeRequirements(user.requirements));
  setSearchOptional(normalizeRequirements(user.optionalRequirements));
  setSearchProhibited(normalizeProhibited(user.prohibitedRoles));
  setFiltersOpen(true);
  notify('Applied your profile Looking for preferences to search.');
 };

 const resetSearchFilters=()=>{
  setSearchQuery('');
  setSearchMinRating(0);
  setSearchNeeds([]);
  setSearchOptional([]);
  setSearchProhibited([]);
  setSearchMatchAll(false);
  setSearchSort('match');
 };

 const peopleToSuggest=token?(serverSuggestions||[]):suggestions;
 const openProfile=p=>{if(!p)return;setSelected(normalizePerson(p));setModal('person');};
 const invitePerson=p=>{
  if(!p)return;
  const existingState=getInviteStateForPerson(p.id);
  if(existingState==='sent'){
   openInvites('sent');
   return notify(`You already have a pending invitation to ${p.username}.`);
  }
  if(existingState==='received'){
   openInvites('received');
   return notify(`${p.username} already invited you — respond right here.`);
  }
  setSelected(normalizePerson(p));
  setIdea('');
  setModal('invite');
 };

 const openComposeInvite=()=>{
  setComposeQuery('');
  setSelected(null);
  setIdea('');
  setModal('composeInvite');
 };

 const sendInvite=async()=>{
  if(!selected?.id)return notify('Choose a member to invite.');
  const cleanIdea=idea.trim();
  if(cleanIdea.length<10)return notify('Write a short project idea (at least 10 characters).');
  if(sentInvites.some(i=>i.recipientId===selected.id&&i.status==='pending')){
   return notify(`You already have a pending invitation to ${selected.username}.`);
  }
  setInviteBusy(true);
  try{
   let item;
   if(token){
    const raw=project
     ? await api('/projects/'+project.id+'/invites',{method:'POST',token,body:{recipientId:selected.id,idea:cleanIdea}})
     : await api('/invites',{method:'POST',token,body:{recipientId:selected.id,idea:cleanIdea,source:view==='suggestions'?'suggestion':'search'}});
    item=mapServerInvite(raw,user);
    if(!item.recipientProfile)item.recipientProfile=selected;
    if(!item.recipient||item.recipient==='Member')item.recipient=selected.username;
   }else{
    item={
     id:crypto.randomUUID(),
     senderId:user.id,
     sender:user.username,
     senderProfile:user,
     recipientId:selected.id,
     recipient:selected.username,
     recipientProfile:selected,
     idea:cleanIdea,
     source:project?'team':(view==='suggestions'?'suggestion':'search'),
     projectId:project?.id||null,
     status:'pending',
     createdAt:new Date().toISOString()
    };
   }
   setInbox(prev=>[item,...prev.filter(x=>x.id!==item.id)]);
   setModal('');
   setIdea('');
   notify(project
    ? `Team invite sent to ${selected.username}.`
    : `Invitation sent to ${selected.username}. Track it in Invitations.`);
  }catch(err){
   notify(err.message||'Could not send invitation.');
  }finally{
   setInviteBusy(false);
  }
 };

 const respond=async(inv,choice)=>{
  let serverResult=null;
  setRespondingId(inv.id);
  try{
   if(token){
    serverResult=await api('/invites/'+inv.id+'/respond',{method:'POST',token,body:{choice:choice==='accept'?'accept':choice==='chat'?'chat_only':'pass'}});
   }
   const nextStatus=choice==='pass'?'passed':choice==='chat'?'chat_only':'accepted';
   setInbox(prev=>prev.map(x=>x.id===inv.id?{...x,status:nextStatus,respondedAt:new Date().toISOString()}:x));
   if(choice==='pass'){
    setThreads(prev=>prev.filter(t=>t.inviteId!==inv.id&&t.id!=='invite-'+inv.id));
    if(selectedThread==='invite-'+inv.id)setSelectedThread(null);
    notify('Invitation passed.');
    return;
   }
   const partner=inv.senderProfile||personById(inv.senderId)||{id:inv.senderId,username:inv.sender||'Member',rating:0,completedProjects:0,skills:[],requirements:[]};
   if(choice==='chat'){
    const threadId='invite-'+inv.id;
    const thread={
     id:threadId,
     inviteId:inv.id,
     kind:'chat-only',
     members:[user,partner],
     idea:inv.idea,
     inviteStatus:'chat_only',
     isRecipient:inv.recipientId===user?.id,
     projectId:inv.projectId||null,
     messages:[]
    };
    setThreads(prev=>{
     const found=prev.find(t=>t.id===threadId||t.inviteId===inv.id);
     return found?prev.map(t=>t.id===found.id?{...t,...thread,messages:t.messages||[]}:t):[thread,...prev];
    });
    setSelectedThread(threadId);
    navigateTo('messages');
    if(token)loadInviteMessages(inv.id,token,false);
    notify('End-to-end encrypted chat opened; no project has started.');
    return;
   }
   setThreads(prev=>prev.filter(t=>t.inviteId!==inv.id&&t.id!=='invite-'+inv.id));
   if(inv.projectId){
    const join={id:serverResult?.project?.joinRequest?.id||crypto.randomUUID(),person:user};
    setProjects(prev=>prev.map(p=>{
     if(p.id!==inv.projectId)return p;
     if((p.members||[]).some(m=>m.id===user?.id))return p;
     if((p.joinRequests||[]).some(j=>j.person?.id===user?.id))return p;
     return {...p,joinRequests:[...(p.joinRequests||[]),join]};
    }));
    notify('You asked to join. Current members will vote.');
    return;
   }
   const serverTeam=serverResult?.project;
   const members=serverTeam?.members?.length
    ? normalizeUniqueTeamMembers(serverTeam.members)
    : dedupeById([user,partner].map(normalizePerson));
   const p={
    ...(serverTeam||{}),
    id:serverTeam?.id||crypto.randomUUID(),
    name:serverTeam?.name||inv.idea.slice(0,48),
    idea:serverTeam?.idea||inv.idea,
    status:'active',
    members,
    teamProfile:serverTeam?.teamProfile||computeTeamProfile(members),
    createdAt:Date.now()
   };
   setProjects(prev=>[p,...prev.filter(x=>x.id!==p.id)]);
   ensureProjectThread(p);
   navigateTo('project');
   notify('Team formed! Combined offered, required, optional, and prohibited roles are ready.');
  }catch(err){
   notify(err.message||'Could not update invitation.');
  }finally{
   setRespondingId(null);
  }
 };

 const openInviteChat=inv=>{
  const isSender=inv.senderId===user?.id;
  const otherId=isSender?inv.recipientId:inv.senderId;
  const otherProfile=(isSender?inv.recipientProfile:inv.senderProfile)||personById(otherId)||{id:otherId,username:(isSender?inv.recipient:inv.sender)||'Member',rating:0,completedProjects:0,skills:[],requirements:[]};
  const threadId='invite-'+inv.id;
  const thread={
   id:threadId,
   inviteId:inv.id,
   kind:'chat-only',
   members:[user,otherProfile],
   idea:inv.idea,
   inviteStatus:inv.status,
   isRecipient:!isSender,
   projectId:inv.projectId||null,
   messages:[]
  };
  setThreads(prev=>{
   const existing=prev.find(t=>t.id===threadId||t.inviteId===inv.id);
   return existing?prev.map(t=>t.id===existing.id?{...t,...thread,messages:t.messages||[]}:t):[thread,...prev];
  });
  setSelectedThread(threadId);
  navigateTo('messages');
  if(token)loadInviteMessages(inv.id,token,false);
 };

 const takeOutgoingInvite=async id=>{
  const inv=inbox.find(x=>x.id===id);
  if(!inv)return;
  let active=activeProject(user,projects);
  if(token){
   active=(await loadCurrentProject(token))||active;
  }
  if(active){ensureProjectThread(active);navigateTo('project');return;}
  if(inv.projectId)return notify('Your teammate request is waiting for a group vote.');
  const recipient=inv.recipientProfile||personById(inv.recipientId);
  if(!recipient)return notify('This project is no longer active.');
  const members=dedupeById([user,recipient].map(normalizePerson));
  const nextProject={id:crypto.randomUUID(),name:inv.idea.slice(0,48),idea:inv.idea,status:'active',members,teamProfile:computeTeamProfile(members),createdAt:Date.now()};
  setProjects(prev=>[nextProject,...prev]);
  ensureProjectThread(nextProject);
  navigateTo('project');
  notify(recipient.username+' accepted. Your team workspace is ready.');
 };

 const ensureProjectThread=p=>{
  if(!p)return;
  const chatId='chat-'+p.id;
  const roster=p.status==='active'
   ? (p.members||[])
   : (p.allMembers?.length?p.allMembers:(p.members||[])).filter(m=>m.leftReason!=='kicked');
  setThreads(prev=>{
   const found=prev.find(t=>t.projectId===p.id||t.id===chatId);
   if(found){
    return prev.map(t=>t.id===found.id?{...t,id:chatId,projectId:p.id,projectStatus:p.status||'active',name:p.name,idea:p.idea,members:roster}:t);
   }
   return [{
    id:chatId,
    projectId:p.id,
    projectStatus:p.status||'active',
    kind:'project',
    name:p.name,
    members:roster,
    idea:p.idea,
    messages:[{id:'sys-welcome-'+p.id,kind:'system',senderName:'ProjectCrew',from:'ProjectCrew',body:'Your project chat is ready. Messages are end-to-end encrypted.',text:'Your project chat is ready. Messages are end-to-end encrypted.',createdAt:new Date().toISOString()}]
   },...prev];
  });
  setSelectedThread(chatId);
 };

 const openProjectChat=()=>{
  if(!project)return notify('No active project yet.');
  ensureProjectThread(project);
  navigateTo('messages');
  if(token)loadProjectMessages(project.id,token,false);
 };

 const openPastProjectChat=proj=>{
  if(!proj?.id)return;
  if(proj.myMembership?.leftReason==='kicked')return notify('Chat history is closed because you were removed from this project.');
  ensureProjectThread(proj);
  navigateTo('messages');
  if(token)loadProjectMessages(proj.id,token,false);
 };

 const openDirectChatWithPerson=async person=>{
  const target=normalizePerson(person);
  if(!target?.id||target.id===user?.id)return;
  if(blockedIdSet.has(target.id))return notify('Unblock this user first to message them.');
  if(token){
   try{
    const conv=await api('/direct-chats',{method:'POST',token,body:{partnerId:target.id}});
    const convId=conv.id;
    const partner=conv.partner?normalizePerson(conv.partner):target;
    const threadId='direct-'+convId;
    setDirectChats(prev=>prev.some(c=>c.id===convId)?prev:[{id:convId,partnerId:partner.id,partner,sharedProjects:conv.sharedProjects||[],createdAt:conv.createdAt},...prev]);
    setThreads(prev=>{
     const existing=prev.find(t=>t.id===threadId||t.conversationId===convId);
     const base={id:threadId,conversationId:convId,kind:'direct',members:[user,partner],sharedProjects:conv.sharedProjects||[],messages:[]};
     return existing?prev.map(t=>t.id===existing.id?{...t,...base,messages:t.messages||[]}:t):[base,...prev];
    });
    setSelectedThread(threadId);
    setModal('');
    navigateTo('messages');
    loadDirectMessages(convId,token,false);
   }catch(err){
    notify(err.message||'Could not open teammate chat.');
   }
   return;
  }
  const convId='demo-'+target.id;
  const threadId='direct-'+convId;
  setThreads(prev=>{
   const existing=prev.find(t=>t.id===threadId||t.conversationId===convId);
   const base={id:threadId,conversationId:convId,kind:'direct',members:[user,target],sharedProjects:target.sharedProjects||[],messages:[]};
   return existing?prev.map(t=>t.id===existing.id?{...t,...base,messages:t.messages||[]}:t):[base,...prev];
  });
  setSelectedThread(threadId);
  setModal('');
  navigateTo('messages');
 };

 const appendDemoProjectSystemMessage=(projectId,text)=>{
  const chatId='chat-'+projectId;
  const sys={
   id:crypto.randomUUID(),
   projectId,
   kind:'system',
   senderId:null,
   senderName:'ProjectCrew',
   from:'ProjectCrew',
   body:text,
   text,
   createdAt:new Date().toISOString()
  };
  setThreads(prev=>{
   const found=prev.find(t=>t.projectId===projectId||t.id===chatId);
   if(!found)return prev;
   return prev.map(t=>t.id===found.id?{...t,messages:[...(t.messages||[]),sys]}:t);
  });
 };

 const activeThread=useMemo(()=>{
  if(!threads.length)return null;
  return threads.find(t=>t.id===selectedThread)||threads[0]||null;
 },[threads,selectedThread]);

 const getProjectMessagesFor=projId=>{
  if(!projId)return [];
  if(token)return projectMessagesById[projId]||[];
  const t=threads.find(x=>x.projectId===projId||x.id==='chat-'+projId);
  return (t?.messages||[]).map((m,idx)=>({
   id:m.id||`demo-${idx}`,
   senderId:m.senderId||(m.from===user?.username?user?.id:null),
   senderName:m.senderName||m.from||'Member',
   body:m.decryptedPlaintext??m.body??m.text??'',
   encrypted:Boolean(m.encrypted),
   kind:m.kind||(m.from==='ProjectCrew'?'system':'message'),
   createdAt:m.createdAt||null
  }));
 };

 const activeProjectMessages=useMemo(
  ()=>getProjectMessagesFor(project?.id),
  [project?.id,token,projectMessagesById,threads,user?.id,user?.username]
 );

 const activeThreadProjectMessages=useMemo(()=>{
  if(activeThread?.kind!=='project'||!activeThread?.projectId)return [];
  return getProjectMessagesFor(activeThread.projectId);
 },[activeThread?.kind,activeThread?.projectId,token,projectMessagesById,threads,user?.id,user?.username]);

 const activeInviteThreadMessages=useMemo(()=>{
  if(!activeThread||activeThread.kind!=='chat-only'||!activeThread.inviteId)return [];
  if(token)return inviteMessagesById[activeThread.inviteId]||[];
  return (activeThread.messages||[]).map((m,idx)=>({
   id:m.id||`inv-demo-${idx}`,
   senderId:m.senderId||(m.from===user?.username?user?.id:null),
   senderName:m.senderName||m.from||'Member',
   senderAvatarUrl:m.senderAvatarUrl||m.avatar_url||null,
   body:m.decryptedPlaintext??m.body??m.text??'',
   encrypted:Boolean(m.encrypted),
   kind:m.kind||(m.from==='ProjectCrew'?'system':'message'),
   createdAt:m.createdAt||null
  }));
 },[activeThread,token,inviteMessagesById,user?.id,user?.username]);

 const activeDirectThreadMessages=useMemo(()=>{
  if(!activeThread||activeThread.kind!=='direct'||!activeThread.conversationId)return [];
  if(token)return directMessagesById[activeThread.conversationId]||[];
  return (activeThread.messages||[]).map((m,idx)=>({
   id:m.id||`dir-demo-${idx}`,
   senderId:m.senderId||(m.from===user?.username?user?.id:null),
   senderName:m.senderName||m.from||'Member',
   senderAvatarUrl:m.senderAvatarUrl||m.avatar_url||null,
   body:m.decryptedPlaintext??m.body??m.text??'',
   encrypted:Boolean(m.encrypted),
   kind:m.kind||(m.from==='ProjectCrew'?'system':'message'),
   createdAt:m.createdAt||null
  }));
 },[activeThread,token,directMessagesById,user?.id,user?.username]);

 const scrollChatToBottom=ref=>{
  requestAnimationFrame(()=>{
   const el=ref?.current;
   if(el)el.scrollTop=el.scrollHeight;
  });
 };

 useEffect(()=>{
  const key=view==='project'
   ? `project:${project?.id||''}`
   : `messages:${activeThread?.id||''}`;
  const count=view==='project'
   ? activeProjectMessages.length
   : activeThread?.kind==='project'
    ? activeThreadProjectMessages.length
    : activeThread?.kind==='direct'
     ? activeDirectThreadMessages.length
     : activeInviteThreadMessages.length;
  const prevCount=lastChatCountsRef.current[key]??-1;
  const threadSwitched=lastThreadKeyRef.current!==key;
  lastChatCountsRef.current[key]=count;
  lastThreadKeyRef.current=key;
  if(threadSwitched||count>prevCount){
   if(view==='messages')scrollChatToBottom(chatLogRef);
   if(view==='project')scrollChatToBottom(inlineChatLogRef);
  }
 },[activeProjectMessages.length,activeThreadProjectMessages.length,activeInviteThreadMessages.length,activeDirectThreadMessages.length,activeThread?.id,activeThread?.kind,view,project?.id]);

 const sendProjectMessage=async(rawText=message,targetProj=project)=>{
  const body=String(rawText||'').trim();
  if(!body||!targetProj?.id||chatSending)return;
  if(body.length>2000)return notify('Messages can be up to 2,000 characters.');
  if(token){
   if(e2eeStatus==='needs_unlock'||!e2eeKeysRef.current?.privateKey){
    return notify('Unlock your end-to-end encryption key first to send messages.');
   }
   setChatSending(true);
   setChatError('');
   try{
    const {writeKey,writeKeyVersion}=await ensureRoomKeys('project',targetProj.id,token,{forceRefresh:true});
    if(!writeKey)throw new Error('Could not initialize room encryption key.');
    const envelope=await encryptRoomMessage({
     plaintext:body,
     roomKey:writeKey,
     roomType:'project',
     roomId:targetProj.id,
     keyVersion:writeKeyVersion
    });
    const res=await api('/projects/'+targetProj.id+'/messages',{method:'POST',token,body:{body:envelope}});
    const saved=res?.message;
    if(saved){
     const displayMsg={...saved,body,encrypted:true,decrypted:true,keyVersion:writeKeyVersion};
     setProjectMessagesById(prev=>{
      const existing=prev[targetProj.id]||[];
      if(existing.some(m=>m.id===saved.id))return prev;
      return {...prev,[targetProj.id]:[...existing,displayMsg]};
     });
    }
    if(typeof res?.persisted==='boolean')setChatPersisted(res.persisted);
    setMessage('');
    scrollChatToBottom(chatLogRef);
    scrollChatToBottom(inlineChatLogRef);
   }catch(err){
    setChatError(err.message||'Message could not be sent.');
    notify(err.message||'Message could not be sent.');
   }finally{
    setChatSending(false);
   }
   return;
  }
  const {writeKey,writeKeyVersion}=await ensureRoomKeys('project',targetProj.id,null);
  const cipher=await encryptRoomMessage({
   plaintext:body,
   roomKey:writeKey,
   roomType:'project',
   roomId:targetProj.id,
   keyVersion:writeKeyVersion
  });
  const dec=await decryptRoomMessage({
   envelopeBody:cipher,
   roomKeysByVersion:new Map([[writeKeyVersion,writeKey]]),
   roomType:'project',
   roomId:targetProj.id
  });
  const chatId='chat-'+targetProj.id;
  const demoMsg={
   id:crypto.randomUUID(),
   projectId:targetProj.id,
   senderId:user.id,
   senderName:user.username,
   from:user.username,
   body:dec.ok?dec.text:body,
   text:dec.ok?dec.text:body,
   decryptedPlaintext:dec.ok?dec.text:body,
   envelope:cipher,
   encrypted:true,
   kind:'message',
   createdAt:new Date().toISOString()
  };
  setThreads(prev=>{
   const found=prev.find(t=>t.projectId===targetProj.id||t.id===chatId);
   if(found){
    return prev.map(t=>t.id===found.id?{...t,messages:[...(t.messages||[]),demoMsg]}:t);
   }
   return [{id:chatId,projectId:targetProj.id,projectStatus:targetProj.status||'active',kind:'project',name:targetProj.name,members:targetProj.members||[],idea:targetProj.idea||'',messages:[demoMsg]},...prev];
  });
  setMessage('');
  scrollChatToBottom(chatLogRef);
  scrollChatToBottom(inlineChatLogRef);
 };

 const sendInviteMessage=async(inviteId,rawText=message)=>{
  const body=String(rawText||'').trim();
  if(!body||!inviteId||chatSending)return;
  if(body.length>2000)return notify('Messages can be up to 2,000 characters.');
  if(token){
   if(e2eeStatus==='needs_unlock'||!e2eeKeysRef.current?.privateKey){
    return notify('Unlock your end-to-end encryption key first to send messages.');
   }
   setChatSending(true);
   setChatError('');
   try{
    const {writeKey,writeKeyVersion}=await ensureRoomKeys('invite',inviteId,token,{forceRefresh:true});
    if(!writeKey)throw new Error('Could not initialize conversation encryption key.');
    const envelope=await encryptRoomMessage({
     plaintext:body,
     roomKey:writeKey,
     roomType:'invite',
     roomId:inviteId,
     keyVersion:writeKeyVersion
    });
    const res=await api('/invites/'+inviteId+'/messages',{method:'POST',token,body:{body:envelope}});
    const saved=res?.message;
    if(saved){
     const displayMsg={...saved,body,encrypted:true,decrypted:true,keyVersion:writeKeyVersion};
     setInviteMessagesById(prev=>{
      const existing=prev[inviteId]||[];
      if(existing.some(m=>m.id===saved.id))return prev;
      return {...prev,[inviteId]:[...existing,displayMsg]};
     });
    }
    if(typeof res?.persisted==='boolean')setInviteChatPersisted(res.persisted);
    setMessage('');
    scrollChatToBottom(chatLogRef);
   }catch(err){
    setChatError(err.message||'Message could not be sent.');
    notify(err.message||'Message could not be sent.');
   }finally{
    setChatSending(false);
   }
   return;
  }
  const {writeKey,writeKeyVersion}=await ensureRoomKeys('invite',inviteId,null);
  const cipher=await encryptRoomMessage({
   plaintext:body,
   roomKey:writeKey,
   roomType:'invite',
   roomId:inviteId,
   keyVersion:writeKeyVersion
  });
  const localMsg={
   id:crypto.randomUUID(),
   senderId:user.id,
   from:user.username,
   senderName:user.username,
   body,
   text:body,
   decryptedPlaintext:body,
   envelope:cipher,
   encrypted:true,
   kind:'message',
   createdAt:new Date().toISOString()
  };
  setThreads(prev=>prev.map(t=>(t.id==='invite-'+inviteId||t.inviteId===inviteId)?{...t,messages:[...(t.messages||[]),localMsg]}:t));
  setMessage('');
  scrollChatToBottom(chatLogRef);
 };

 const sendDirectMessage=async(convId,rawText=message)=>{
  const body=String(rawText||'').trim();
  if(!body||!convId||chatSending)return;
  if(body.length>2000)return notify('Messages can be up to 2,000 characters.');
  if(token){
   if(e2eeStatus==='needs_unlock'||!e2eeKeysRef.current?.privateKey){
    return notify('Unlock your end-to-end encryption key first to send messages.');
   }
   setChatSending(true);
   setChatError('');
   try{
    const {writeKey,writeKeyVersion}=await ensureRoomKeys('direct',convId,token,{forceRefresh:true});
    if(!writeKey)throw new Error('Could not initialize direct chat encryption key.');
    const envelope=await encryptRoomMessage({
     plaintext:body,
     roomKey:writeKey,
     roomType:'direct',
     roomId:convId,
     keyVersion:writeKeyVersion
    });
    const res=await api('/direct-chats/'+convId+'/messages',{method:'POST',token,body:{body:envelope}});
    const saved=res?.message;
    if(saved){
     const displayMsg={...saved,body,encrypted:true,decrypted:true,keyVersion:writeKeyVersion};
     setDirectMessagesById(prev=>{
      const existing=prev[convId]||[];
      if(existing.some(m=>m.id===saved.id))return prev;
      return {...prev,[convId]:[...existing,displayMsg]};
     });
    }
    if(typeof res?.persisted==='boolean')setDirectChatPersisted(res.persisted);
    setMessage('');
    scrollChatToBottom(chatLogRef);
   }catch(err){
    setChatError(err.message||'Message could not be sent.');
    notify(err.message||'Message could not be sent.');
   }finally{
    setChatSending(false);
   }
   return;
  }
  const {writeKey,writeKeyVersion}=await ensureRoomKeys('direct',convId,null);
  const cipher=await encryptRoomMessage({
   plaintext:body,
   roomKey:writeKey,
   roomType:'direct',
   roomId:convId,
   keyVersion:writeKeyVersion
  });
  const localMsg={
   id:crypto.randomUUID(),
   senderId:user.id,
   senderName:user.username,
   senderAvatarUrl:user.avatar_url||null,
   from:user.username,
   body,
   text:body,
   decryptedPlaintext:body,
   envelope:cipher,
   encrypted:true,
   kind:'message',
   createdAt:new Date().toISOString()
  };
  setThreads(prev=>prev.map(t=>(t.id==='direct-'+convId||t.conversationId===convId)?{...t,messages:[...(t.messages||[]),localMsg]}:t));
  setMessage('');
  scrollChatToBottom(chatLogRef);
 };

 const sendMessage=async()=>{
  const body=message.trim();
  if(!body||!activeThread)return;
  if(activeThread.kind==='project'&&activeThread.projectId){
   const targetProj=projects.find(p=>p.id===activeThread.projectId)||project||{id:activeThread.projectId,name:activeThread.name,status:activeThread.projectStatus||'completed',members:activeThread.members||[],idea:activeThread.idea||''};
   return sendProjectMessage(body,targetProj);
  }
  if(activeThread.kind==='direct'&&activeThread.conversationId){
   return sendDirectMessage(activeThread.conversationId,body);
  }
  if(activeThread.kind==='chat-only'&&activeThread.inviteId){
   return sendInviteMessage(activeThread.inviteId,body);
  }
 };

 const computeDemoRatingClassification=proj=>{
  if(!proj||!user)return {ratable:[],nonOverlapping:[],stillActiveTogether:[]};
  const fallbackJoin=proj.created_at||(proj.createdAt?new Date(proj.createdAt).toISOString():new Date(Date.now()-60000).toISOString());
  const source=proj.allMembers?.length?proj.allMembers:(proj.members||[]);
  const withDates=source.map(m=>({
   ...m,
   joinedAt:m.joinedAt||m.joined_at||fallbackJoin,
   leftAt:m.leftAt||m.left_at||null
  }));
  const mine=withDates.find(m=>m.id===user.id);
  if(!mine)return {ratable:[],nonOverlapping:[],stillActiveTogether:[]};
  const endedIso=proj.completed_at||(proj.finishedAt?new Date(proj.finishedAt).toISOString():null);
  return classifyRatingTargets(mine,withDates,proj.status,endedIso);
 };

 const leaveProject=async()=>{
  if(!project||leaveBusy)return;
  setLeaveBusy(true);
  projectSyncEpochRef.current+=1;
  try{
   const leavingId=project.id;
   const leavingName=project.name;
   if(token){
    handledClosedIdsRef.current.add(leavingId);
    activeProjectSnapshotRef.current=null;
    const result=await api('/projects/'+leavingId+'/leave',{method:'POST',token,body:{}});
    projectSyncEpochRef.current+=1;
    const historyList=await loadProjectHistory(token,true);
    const freshMe=await api('/me',{token}).catch(()=>null);
    if(freshMe)setUser(normalizePerson(freshMe));
    const ended=result?.project?normalizeHistoryProject(result.project):(historyList.find(p=>p.id===leavingId)||null);
    setModal('');
    navigateTo('projects',{replace:true});
    notify(result?.closed
     ? `You left "${leavingName}". The project has now closed.`
     : `You left "${leavingName}". You can rate teammates whose time overlapped with yours.`);
    if(ended&&(ended.ratableMembers||[]).length){
     openRatingsForProject(ended);
    }
    loadTeamSuggestions(token,true);
    loadPastTeammates(token,true);
    return;
   }
   // Demo mode leave anytime with chronological leftAt stamp
   const nowIso=new Date().toISOString();
   const baseJoin=project.created_at||(project.createdAt?new Date(project.createdAt).toISOString():new Date(Date.now()-60000).toISOString());
   const allBase=(project.allMembers?.length?project.allMembers:project.members).map(m=>({
    ...m,
    joinedAt:m.joinedAt||baseJoin,
    leftAt:m.id===user.id?nowIso:(m.leftAt||null),
    leftReason:m.id===user.id?'left':(m.leftReason||null)
   }));
   const remaining=allBase.filter(m=>!m.leftAt);
   const nextStatus=remaining.length?project.status:'dissolved';
   const updated={
    ...project,
    status:nextStatus,
    completed_at:nextStatus!=='active'?nowIso:(project.completed_at||null),
    members:remaining,
    allMembers:allBase,
    leftMemberIds:[...new Set([...(project.leftMemberIds||[]),user.id])],
    myMembership:{joinedAt:allBase.find(m=>m.id===user.id)?.joinedAt||baseJoin,leftAt:nowIso,leftReason:'left'}
   };
   const cls=computeDemoRatingClassification(updated);
   updated.ratableMembers=cls.ratable;
   updated.nonOverlappingMembers=cls.nonOverlapping;
   setProjects(prev=>prev.map(p=>p.id===leavingId?updated:p));
   appendDemoProjectSystemMessage(leavingId,`${user.username} left the team.`);
   setModal('');
   navigateTo('projects',{replace:true});
   notify(`You left "${leavingName}".`);
   if(cls.ratable.length)openRatingsForProject(updated);
  }catch(err){
   handledClosedIdsRef.current.delete(project?.id);
   notify(err.message||'Could not leave this project.');
  }finally{
   setLeaveBusy(false);
  }
 };

 const applyDemoCloseVote=(voterId,mode)=>{
  if(!project)return;
  const activeIds=project.members.map(m=>m.id);
  const prevVotes={...(project.closeVote?.votes||{})};
  if(mode==='cancel')delete prevVotes[voterId];
  else prevVotes[voterId]=mode;
  const closeVote=evaluateCloseVotes(prevVotes,activeIds);
  const voterName=project.members.find(m=>m.id===voterId)?.username||'Member';
  if(closeVote.closedMode){
   const nowIso=new Date().toISOString();
   const baseJoin=project.created_at||(project.createdAt?new Date(project.createdAt).toISOString():new Date(Date.now()-60000).toISOString());
   const allMembers=(project.allMembers?.length?project.allMembers:project.members).map(m=>({...m,joinedAt:m.joinedAt||baseJoin}));
   const done={
    ...project,
    status:closeVote.closedMode,
    completed_at:nowIso,
    finishedAt:Date.now(),
    allMembers,
    closeVote,
    kickProposals:[]
   };
   const cls=computeDemoRatingClassification(done);
   done.ratableMembers=cls.ratable;
   done.nonOverlappingMembers=cls.nonOverlapping;
   setProjects(prev=>prev.map(p=>p.id===project.id?done:p));
   appendDemoProjectSystemMessage(project.id,`All members voted to ${closeVote.closedMode==='completed'?'finish':'dissolve'}. Project closed for everyone!`);
   navigateTo('projects',{replace:true});
   notify(`Unanimous vote reached! "${project.name}" is now ${closeVote.closedMode}. You can still message the team or continue together.`);
   if(cls.ratable.length)openRatingsForProject(done);
   return;
  }
  setProjects(prev=>prev.map(p=>p.id===project.id?{...p,closeVote}:p));
  if(mode==='cancel'){
   appendDemoProjectSystemMessage(project.id,`${voterName} withdrew their closure vote.`);
   notify('Closure vote withdrawn.');
  }else{
   const cnt=mode==='completed'?closeVote.completedCount:closeVote.dissolvedCount;
   appendDemoProjectSystemMessage(project.id,`${voterName} voted to ${mode==='completed'?'finish':'dissolve'} (${cnt}/${closeVote.total}).`);
   notify(`Vote recorded: ${cnt}/${closeVote.total} unanimous votes to ${mode==='completed'?'finish':'dissolve'}.`);
  }
 };

 const castFinishVote=async mode=>{
  if(!project||closeVoteBusy)return;
  const targetProjectId=project.id;
  const targetProjectName=project.name;
  const prevCloseVote=project.closeVote||evaluateCloseVotes({},project.members.map(m=>m.id));
  const currentMine=prevCloseVote.votes?.[user.id]||null;
  const nextMode=mode==='cancel'||currentMine===mode?'cancel':mode;
  if(!token){
   applyDemoCloseVote(user.id,nextMode);
   return;
  }
  const optimisticVotes={...(prevCloseVote.votes||{})};
  if(nextMode==='cancel')delete optimisticVotes[user.id];
  else optimisticVotes[user.id]=nextMode;
  const optimisticCloseVote=evaluateCloseVotes(optimisticVotes,project.members.map(m=>m.id));
  projectSyncEpochRef.current+=1;
  setProjects(prev=>prev.map(p=>p.id===targetProjectId?{...p,closeVote:optimisticCloseVote}:p));
  setCloseVoteBusy(true);
  try{
   const res=await api('/projects/'+targetProjectId+'/finish-vote',{method:'POST',token,body:{mode:nextMode}});
   projectSyncEpochRef.current+=1;
   if(res?.closed){
    handledClosedIdsRef.current.add(targetProjectId);
    activeProjectSnapshotRef.current=null;
    const historyList=await loadProjectHistory(token,true);
    const freshMe=await api('/me',{token}).catch(()=>null);
    if(freshMe)setUser(normalizePerson(freshMe));
    const ended=res.project?normalizeHistoryProject(res.project):(historyList.find(p=>p.id===targetProjectId)||null);
    if(ended){
     setThreads(prev=>prev.map(t=>(t.projectId===ended.id||t.id==='chat-'+ended.id)?{...t,projectStatus:ended.status,members:(ended.allMembers||ended.members||[]).filter(m=>m.leftReason!=='kicked')}:t));
    }
    navigateTo('projects');
    notify(`Unanimous vote reached! "${targetProjectName}" is now ${res.status} for everyone.`);
    if(ended&&(ended.ratableMembers||[]).length){
     openRatingsForProject(ended);
    }
    loadTeamSuggestions(token,true);
    loadPastTeammates(token,true);
    return;
   }
   setProjects(prev=>prev.map(p=>p.id===targetProjectId?{...p,closeVote:res.closeVote||optimisticCloseVote}:p));
   loadProjectMessages(targetProjectId,token,true);
   if(nextMode==='cancel'){
    notify('Your closure vote was withdrawn.');
   }else{
    const cnt=nextMode==='completed'?(res.closeVote?.completedCount||optimisticCloseVote.completedCount):(res.closeVote?.dissolvedCount||optimisticCloseVote.dissolvedCount);
    const tot=res.closeVote?.total||project.members.length;
    notify(`Voted to ${nextMode==='completed'?'finish':'dissolve'} (${cnt}/${tot}). Project closes automatically when everyone agrees.`);
   }
  }catch(err){
   projectSyncEpochRef.current+=1;
   setProjects(prev=>prev.map(p=>p.id===targetProjectId?{...p,closeVote:prevCloseVote}:p));
   notify(err.message||'Could not update your vote.');
  }finally{
   setCloseVoteBusy(false);
  }
 };

 const openKickModal=member=>{
  if(!project||!member||member.id===user.id)return;
  const threshold=kickVoteThreshold(project.members.length);
  if(!threshold.possible){
   return notify('A 3/5 removal vote requires at least 3 active members. On a smaller team, leave anytime or vote to dissolve.');
  }
  if((project.kickProposals||[]).some(k=>k.targetId===member.id&&k.status==='voting')){
   return notify(`A removal vote for ${member.username} is already active.`);
  }
  setKickTarget(member);
  setKickReason('');
  setModal('kick');
 };

 const startKickVote=async()=>{
  if(!project||!kickTarget)return;
  const cleanReason=kickReason.trim();
  if(!token){
   const activeIds=project.members.map(m=>m.id);
   const votes={[user.id]:true};
   const tally=evaluateKickTally(votes,activeIds,kickTarget.id);
   const prop={
    id:crypto.randomUUID(),
    projectId:project.id,
    targetId:kickTarget.id,
    targetProfile:kickTarget,
    initiatedBy:user.id,
    initiatorName:user.username,
    reason:cleanReason,
    status:'voting',
    createdAt:new Date().toISOString(),
    votes,
    tally
   };
   setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:[...(p.kickProposals||[]),prop]}:p));
   appendDemoProjectSystemMessage(project.id,`${user.username} started a 3/5 majority vote to remove ${kickTarget.username} (1/${tally.needed} yes).`);
   setModal('');
   setKickTarget(null);
   setKickReason('');
   notify(`Started 3/5 removal vote for ${prop.targetProfile.username} (needs ${tally.needed}/${tally.total} yes).`);
   return;
  }
  setKickBusyId(kickTarget.id);
  projectSyncEpochRef.current+=1;
  try{
   const res=await api('/projects/'+project.id+'/kick-votes',{method:'POST',token,body:{targetId:kickTarget.id,reason:cleanReason}});
   projectSyncEpochRef.current+=1;
   if(res?.proposal){
    setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:[...(p.kickProposals||[]).filter(k=>k.id!==res.proposal.id),res.proposal]}:p));
   }
   loadProjectMessages(project.id,token,true);
   const t=res?.tally;
   setModal('');
   setKickTarget(null);
   setKickReason('');
   notify(`Removal vote started (${t?.yes||1}/${t?.needed||2} yes needed for 3/5 majority).`);
  }catch(err){
   notify(err.message||'Could not start removal vote.');
  }finally{
   setKickBusyId(null);
  }
 };

 const applyDemoKickVote=(proposalId,voterId,approve)=>{
  if(!project)return;
  const prop=(project.kickProposals||[]).find(k=>k.id===proposalId);
  if(!prop||voterId===prop.targetId)return;
  const activeIds=project.members.map(m=>m.id);
  const nextVotes={...(prop.votes||{}),[voterId]:approve};
  const tally=evaluateKickTally(nextVotes,activeIds,prop.targetId);
  const targetName=prop.targetProfile?.username||'Member';
  if(tally.outcome==='passed'){
   const nowIso=new Date().toISOString();
   const baseJoin=project.created_at||(project.createdAt?new Date(project.createdAt).toISOString():new Date(Date.now()-60000).toISOString());
   const allBase=(project.allMembers?.length?project.allMembers:project.members).map(m=>({
    ...m,
    joinedAt:m.joinedAt||baseJoin,
    leftAt:m.id===prop.targetId?nowIso:(m.leftAt||null),
    leftReason:m.id===prop.targetId?'kicked':(m.leftReason||null)
   }));
   const nextMembers=allBase.filter(m=>!m.leftAt);
   const nextCloseMap={...(project.closeVote?.votes||{})};
   delete nextCloseMap[prop.targetId];
   const nextClose=evaluateCloseVotes(nextCloseMap,nextMembers.map(m=>m.id));
   const nextThreshold=kickVoteThreshold(nextMembers.length);
   const updated={
    ...project,
    members:nextMembers,
    allMembers:allBase,
    teamProfile:computeTeamProfile(nextMembers),
    leftMemberIds:[...new Set([...(project.leftMemberIds||[]),prop.targetId])],
    closeVote:nextClose,
    kickThreshold:nextThreshold,
    kickProposals:nextThreshold.possible?(project.kickProposals||[]).filter(k=>k.id!==proposalId&&k.targetId!==prop.targetId):[]
   };
   setProjects(prev=>prev.map(p=>p.id===project.id?updated:p));
   appendDemoProjectSystemMessage(project.id,`${targetName} was removed by 3/5 majority vote (${tally.yes}/${tally.total} yes). Team roles updated.`);
   notify(`${targetName} was removed by 3/5 majority vote (${tally.yes}/${tally.total}).`);
   return;
  }
  if(tally.outcome==='rejected'){
   setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:(p.kickProposals||[]).filter(k=>k.id!==proposalId)}:p));
   appendDemoProjectSystemMessage(project.id,`Removal vote for ${targetName} closed (${tally.yes}/${tally.total} yes — did not reach 3/5 majority).`);
   notify(`Removal vote for ${targetName} did not reach 3/5 majority.`);
   return;
  }
  setProjects(prev=>prev.map(p=>p.id===project.id?{
   ...p,
   kickProposals:(p.kickProposals||[]).map(k=>k.id===proposalId?{...k,votes:tally.votes,tally}:k)
  }:p));
  notify(`Vote recorded (${tally.yes}/${tally.needed} yes needed · ${tally.percent}% of team).`);
 };

 const voteKick=async(proposalId,approve)=>{
  if(!project)return;
  if(!token){
   applyDemoKickVote(proposalId,user.id,approve);
   return;
  }
  setKickBusyId(proposalId);
  projectSyncEpochRef.current+=1;
  try{
   const res=await api('/projects/'+project.id+'/kick-votes/'+proposalId+'/vote',{method:'POST',token,body:{approve}});
   projectSyncEpochRef.current+=1;
   if(res?.outcome==='passed'){
    notify(`${res.kicked?.username||'Member'} was removed by a 3/5 majority vote (${res.tally?.yes}/${res.tally?.total} yes).`);
    await loadCurrentProject(token);
    loadProjectMessages(project.id,token,true);
    loadAvailablePeople(token,true);
   }else if(res?.outcome==='rejected'){
    setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:(p.kickProposals||[]).filter(k=>k.id!==proposalId)}:p));
    loadProjectMessages(project.id,token,true);
    notify(`Removal vote for ${res.target?.username||'member'} closed — did not reach 3/5 majority.`);
   }else if(res?.outcome==='cancelled'){
    setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:(p.kickProposals||[]).filter(k=>k.id!==proposalId)}:p));
    notify('Removal vote cancelled.');
   }else{
    setProjects(prev=>prev.map(p=>p.id===project.id?{
     ...p,
     kickProposals:(p.kickProposals||[]).map(k=>k.id===proposalId?{...k,votes:res.tally?.votes||k.votes,tally:res.tally||k.tally}:k)
    }:p));
    notify(`Your ${approve?'Yes (kick)':'No (keep)'} vote was recorded (${res.tally?.yes}/${res.tally?.needed} yes needed).`);
   }
  }catch(err){
   notify(err.message||'Could not save your vote.');
  }finally{
   setKickBusyId(null);
  }
 };

 const cancelKickVote=async proposalId=>{
  if(!project)return;
  if(!token){
   setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:(p.kickProposals||[]).filter(k=>k.id!==proposalId)}:p));
   notify('Removal vote cancelled.');
   return;
  }
  setKickBusyId(proposalId);
  projectSyncEpochRef.current+=1;
  try{
   await api('/projects/'+project.id+'/kick-votes/'+proposalId,{method:'DELETE',token});
   projectSyncEpochRef.current+=1;
   setProjects(prev=>prev.map(p=>p.id===project.id?{...p,kickProposals:(p.kickProposals||[]).filter(k=>k.id!==proposalId)}:p));
   loadProjectMessages(project.id,token,true);
   notify('Removal vote cancelled.');
  }catch(err){
   notify(err.message||'Could not cancel removal vote.');
  }finally{
   setKickBusyId(null);
  }
 };

 const ratingModalData=useMemo(()=>{
  if(!ratingProject||!user)return {ratable:[],nonOverlapping:[],stillActiveTogether:[]};
  if(token){
   return {
    ratable:ratingProject.ratableMembers||[],
    nonOverlapping:ratingProject.nonOverlappingMembers||[],
    stillActiveTogether:ratingProject.stillActiveTogether||[]
   };
  }
  return computeDemoRatingClassification(ratingProject);
 },[ratingProject,token,user]);

 const submitRatings=async()=>{
  if(!ratingProject||ratingBusy)return;
  const targets=ratingModalData.ratable;
  if(!targets.length){setModal('');return;}
  const chosen=targets.filter(m=>ratingDraft[m.id]);
  if(!chosen.length)return notify('Select at least one rating (1–5) to submit.');
  setRatingBusy(true);
  try{
   const savedMap={...(ratingProject.myRatings||{})};
   if(token){
    for(const t of chosen){
     const score=Number(ratingDraft[t.id]);
     await api('/projects/'+ratingProject.id+'/ratings',{method:'POST',token,body:{ratedId:t.id,score}});
     savedMap[t.id]=score;
    }
    await loadProjectHistory(token,true);
    if(project?.id===ratingProject.id)await loadCurrentProject(token);
    const freshMe=await api('/me',{token}).catch(()=>null);
    if(freshMe)setUser(normalizePerson(freshMe));
    setModal('');
    notify(`Saved ${chosen.length} ${chosen.length===1?'rating':'ratings'} chronologically for overlapping teammates.`);
    return;
   }
   for(const t of chosen)savedMap[t.id]=Number(ratingDraft[t.id]);
   const allRated=targets.every(t=>Boolean(savedMap[t.id]));
   setProjects(prev=>prev.map(p=>p.id===ratingProject.id?{
    ...p,
    myRatings:savedMap,
    pendingRatingCount:targets.filter(t=>!savedMap[t.id]).length,
    ratingsComplete:allRated
   }:p));
   setModal('');
   notify(`Saved ${chosen.length} ${chosen.length===1?'rating':'ratings'}.`);
  }catch(err){
   notify(err.message||'Could not save ratings.');
  }finally{
   setRatingBusy(false);
  }
 };

 const openContinueModal=({project:oldProj=null,person=null}={})=>{
  if(project)return notify('Finish or leave your current active project before starting a new one.');
  const busyById=new Map(displayedPastTeammates.map(t=>[t.id,Boolean(t.busyOnProject)]));
  if(oldProj){
   const roster=(oldProj.allMembers?.length?oldProj.allMembers:(oldProj.members||[])).filter(
    m=>m.id!==user.id&&m.leftReason!=='kicked'&&!blockedIdSet.has(m.id)
   );
   if(!roster.length)return notify('No non-blocked past teammates from this project are available to continue with.');
   const options=roster.map(m=>({
    ...normalizePerson(m),
    busyOnProject:busyById.get(m.id)||(!token&&Boolean(activeProject(m,projects)))
   }));
   const availableIds=options.filter(o=>!o.busyOnProject).map(o=>o.id);
   setContinueTarget({
    mode:'project',
    projectId:oldProj.id,
    sourceLabel:oldProj.name,
    name:(`${oldProj.name} · Next`).slice(0,80),
    idea:oldProj.idea||'',
    options,
    selectedIds:availableIds.length?availableIds:options.map(o=>o.id)
   });
   setModal('continueProject');
   return;
  }
  const cleanPerson=person?normalizePerson(person):null;
  const options=displayedPastTeammates.length
   ? displayedPastTeammates
   : (cleanPerson?[{...cleanPerson,busyOnProject:false}]:[]);
  if(!options.length)return notify('No past teammates available to continue with yet.');
  const initialId=cleanPerson?.id||(options.find(o=>!o.busyOnProject)?.id||options[0]?.id);
  setContinueTarget({
   mode:'people',
   projectId:null,
   sourceLabel:cleanPerson?cleanPerson.username:'Past teammates',
   name:cleanPerson?`New project with ${cleanPerson.username}`:'Next project',
   idea:'',
   options,
   selectedIds:initialId?[initialId]:[]
  });
  setModal('continueProject');
 };

 const submitContinueProject=async()=>{
  if(!continueTarget||continueBusy)return;
  const cleanName=continueTarget.name.trim();
  const cleanIdea=continueTarget.idea.trim();
  const memberIds=(continueTarget.selectedIds||[]).filter(id=>id&&id!==user?.id&&!blockedIdSet.has(id));
  if(!cleanName)return notify('Enter a project name.');
  if(!memberIds.length)return notify('Select at least one available teammate.');
  setContinueBusy(true);
  projectSyncEpochRef.current+=1;
  try{
   if(token){
    const endpoint=continueTarget.mode==='project'&&continueTarget.projectId
     ? `/projects/${continueTarget.projectId}/continue`
     : '/projects/continue-with-people';
    const created=await api(endpoint,{method:'POST',token,body:{name:cleanName,idea:cleanIdea,memberIds}});
    projectSyncEpochRef.current+=1;
    await loadCurrentProject(token);
    if(created?.id)ensureProjectThread({...created,members:normalizeUniqueTeamMembers(created.members||[])});
    setModal('');
    setContinueTarget(null);
    navigateTo('project');
    notify(`Started "${cleanName}"!`);
    loadTeamSuggestions(token,true);
    return;
   }
   const nowIso=new Date().toISOString();
   const picked=continueTarget.options.filter(o=>memberIds.includes(o.id)&&o.id!==user?.id).map(m=>({...normalizePerson(m),joinedAt:nowIso,leftAt:null,leftReason:null}));
   const nextMembers=dedupeById([{...user,joinedAt:nowIso,leftAt:null,leftReason:null},...picked]);
   const nextProj={
    id:crypto.randomUUID(),
    name:cleanName,
    idea:cleanIdea,
    status:'active',
    createdAt:Date.now(),
    created_at:nowIso,
    completed_at:null,
    ratingsComplete:false,
    leftMemberIds:[],
    members:nextMembers,
    allMembers:nextMembers,
    teamProfile:computeTeamProfile(nextMembers),
    closeVote:evaluateCloseVotes({},nextMembers.map(m=>m.id)),
    kickProposals:[]
   };
   setProjects(prev=>[nextProj,...prev]);
   ensureProjectThread(nextProj);
   setModal('');
   setContinueTarget(null);
   navigateTo('project');
   notify(`Started "${cleanName}"!`);
  }catch(err){
   notify(err.message||'Could not start the continued project.');
  }finally{
   setContinueBusy(false);
  }
 };

 const openNominateModal=()=>{
  if(!project)return notify('Form an active team first.');
  setNominateQuery('');
  setNominateHideConflicts(true);
  setModal('nominate');
  if(token)loadAvailablePeople(token,false,{includeTeamFit:true});
 };

 const nominatePerson=async candidate=>{
  if(!project||!candidate?.id)return;
  if(project.members.some(m=>m.id===candidate.id)){
   return notify(`${candidate.username} is already on your team.`);
  }
  if((project.joinRequests||[]).some(j=>j.person?.id===candidate.id)){
   return notify(`${candidate.username} is already in the team vote queue.`);
  }
  setNominateBusyId(candidate.id);
  projectSyncEpochRef.current+=1;
  try{
   if(token){
    const res=await api('/projects/'+project.id+'/nominate',{method:'POST',token,body:{candidateId:candidate.id}});
    projectSyncEpochRef.current+=1;
    if(res?.outcome==='invited'){
     if(res.invite){
      const mappedInv=mapServerInvite(res.invite,user);
      setInbox(prev=>[mappedInv,...prev.filter(x=>x.id!==mappedInv.id)]);
     }
     loadProjectMessages(project.id,token,true);
     loadAvailablePeople(token,true,{includeTeamFit:true});
     setModal('');
     notify(`Majority approved! Team invitation sent to ${candidate.username}.`);
     return;
    }
    if(res?.outcome==='approved'){
     const nextMembers=res.team?.members?.length
      ? normalizeUniqueTeamMembers(res.team.members)
      : dedupeById([...project.members,normalizePerson(candidate)]);
     setProjects(prev=>prev.map(p=>p.id!==project.id?p:{
      ...p,
      members:nextMembers,
      teamProfile:res.team?.teamProfile||computeTeamProfile(nextMembers)
     }));
     loadProjectMessages(project.id,token,true);
     loadAvailablePeople(token,true,{includeTeamFit:true});
     setModal('');
     notify(`${candidate.username} joined the team and combined team roles updated.`);
     return;
    }
    const jr=res?.request;
    const reqEntry={id:jr?.id||crypto.randomUUID(),origin:'proposal',person:normalizePerson(res?.candidate||candidate)};
    const initialVotes=res?.votes||{[user.id]:true};
    setProjects(prev=>prev.map(p=>p.id!==project.id?p:{
     ...p,
     joinRequests:[...(p.joinRequests||[]).filter(x=>x.id!==reqEntry.id&&x.person?.id!==candidate.id),reqEntry],
     votes:{...(p.votes||{}),[reqEntry.id]:initialVotes}
    }));
    loadProjectMessages(project.id,token,true);
    const needed=res?.tally?.needed||(Math.floor(project.members.length/2)+1);
    notify(`Proposed ${candidate.username} for vote (your Yes vote is recorded — needs ${needed} yes to send invite).`);
    return;
   }
   // Demo mode validation
   const tp=project.teamProfile||computeTeamProfile(project.members||[]);
   const check=evaluateTeamMatch(candidate,tp);
   if(check.reason==='team_prohibits_user_role')return notify(`Cannot propose ${candidate.username}: they hold a role prohibited by your team.`);
   if(check.reason==='user_prohibits_team_required')return notify(`Cannot propose ${candidate.username}: they prohibit a role required by your team.`);
   if(check.reason==='user_prohibits_team_offered')return notify(`Cannot propose ${candidate.username}: they prohibit a role offered by your team.`);
   const total=project.members.length;
   const needed=Math.floor(total/2)+1;
   if(1>=needed){
    const demoInvite={
     id:crypto.randomUUID(),
     senderId:user.id,
     sender:user.username,
     senderProfile:user,
     recipientId:candidate.id,
     recipient:candidate.username,
     recipientProfile:normalizePerson(candidate),
     idea:`Team proposal approved (1/${total} yes) to invite you to "${project.name}": ${project.idea}`.slice(0,500),
     source:'team',
     projectId:project.id,
     approvedProposal:true,
     status:'pending',
     createdAt:new Date().toISOString()
    };
    setInbox(prev=>[demoInvite,...prev]);
    appendDemoProjectSystemMessage(project.id,`Majority approved inviting ${candidate.username} — a team invitation has been sent.`);
    setModal('');
    notify(`Majority approved! Team invitation sent to ${candidate.username}.`);
    return;
   }
   const reqId=crypto.randomUUID();
   const reqEntry={id:reqId,origin:'proposal',person:normalizePerson(candidate)};
   setProjects(prev=>prev.map(p=>p.id!==project.id?p:{
    ...p,
    joinRequests:[...(p.joinRequests||[]),reqEntry],
    votes:{...(p.votes||{}),[reqId]:{[user.id]:true}}
   }));
   appendDemoProjectSystemMessage(project.id,`${user.username} proposed inviting ${candidate.username} by team vote.`);
   notify(`Proposed ${candidate.username} for team vote (1/${needed} yes to send invite).`);
  }catch(err){
   notify(err.message||'Could not propose this member.');
  }finally{
   setNominateBusyId(null);
  }
 };

 const removeJoinRequest=async reqItem=>{
  if(!project||!reqItem?.id)return;
  setRemovingReqId(reqItem.id);
  projectSyncEpochRef.current+=1;
  try{
   if(token){
    await api('/projects/'+project.id+'/join-requests/'+reqItem.id,{method:'DELETE',token});
    projectSyncEpochRef.current+=1;
   }
   setProjects(prev=>prev.map(p=>{
    if(p.id!==project.id)return p;
    const nextVotes={...(p.votes||{})};
    delete nextVotes[reqItem.id];
    return {...p,joinRequests:(p.joinRequests||[]).filter(x=>x.id!==reqItem.id),votes:nextVotes};
   }));
   notify(`Removed ${reqItem.person?.username||'candidate'} from the voting queue.`);
  }catch(err){
   notify(err.message||'Could not remove candidate.');
  }finally{
   setRemovingReqId(null);
  }
 };

 const applyDemoVote=(requestId,voterId,approve)=>{
  if(!project)return;
  let toastText='';
  let createdProposalInvite=null;
  setProjects(prev=>prev.map(p=>{
   if(p.id!==project.id)return p;
   const votes={...(p.votes||{})};
   const nextRow={...(votes[requestId]||{}),[voterId]:approve};
   votes[requestId]=nextRow;
   const jr=p.joinRequests?.find(x=>x.id===requestId);
   if(!jr)return {...p,votes};
   const memberIds=new Set(p.members.map(m=>m.id));
   const activeEntries=Object.entries(nextRow).filter(([id])=>memberIds.has(id));
   const total=p.members.length;
   const needed=Math.floor(total/2)+1;
   const yes=activeEntries.filter(([,v])=>v).length;
   if(yes>=needed){
    delete votes[requestId];
    if(jr.origin==='proposal'){
     toastText=`Majority approved inviting ${jr.person.username} (${yes}/${total} yes) — a team invitation has been sent.`;
     createdProposalInvite={
      id:crypto.randomUUID(),
      senderId:user.id,
      sender:user.username,
      senderProfile:user,
      recipientId:jr.person.id,
      recipient:jr.person.username,
      recipientProfile:jr.person,
      idea:`Team proposal approved (${yes}/${total} yes) to invite you to "${p.name}": ${p.idea}`.slice(0,500),
      source:'team',
      projectId:p.id,
      approvedProposal:true,
      status:'pending',
      createdAt:new Date().toISOString()
     };
     appendDemoProjectSystemMessage(p.id,toastText);
     return {
      ...p,
      joinRequests:p.joinRequests.filter(x=>x.id!==requestId),
      votes
     };
    }
    const nextMembers=dedupeById([...p.members,jr.person]);
    toastText=`${jr.person.username} joined the team by majority vote (${yes}/${total} yes). Team roles updated.`;
    appendDemoProjectSystemMessage(p.id,toastText);
    return {
     ...p,
     members:nextMembers,
     teamProfile:computeTeamProfile(nextMembers),
     joinRequests:p.joinRequests.filter(x=>x.id!==requestId),
     votes
    };
   }
   if(activeEntries.length>=total&&yes<needed){
    delete votes[requestId];
    toastText=`Vote closed for ${jr.person.username} (${yes}/${total} yes — majority not reached).`;
    appendDemoProjectSystemMessage(p.id,toastText);
    return {
     ...p,
     joinRequests:p.joinRequests.filter(x=>x.id!==requestId),
     votes
    };
   }
   toastText=`Vote recorded (${yes}/${needed} yes needed · ${activeEntries.length}/${total} voted).`;
   return {...p,votes};
  }));
  if(createdProposalInvite){
   setInbox(prev=>[createdProposalInvite,...prev]);
  }
  if(toastText)notify(toastText);
 };

 const voteFor=async(requestId,approve)=>{
  if(!project)return;
  if(!token){
   applyDemoVote(requestId,user.id,approve);
   return;
  }
  setVoteBusyId(requestId);
  projectSyncEpochRef.current+=1;
  try{
   const result=await api('/projects/'+project.id+'/join-requests/'+requestId+'/vote',{method:'POST',token,body:{approve}});
   projectSyncEpochRef.current+=1;
   if(result?.outcome==='invited'){
    setProjects(prev=>prev.map(p=>{
     if(p.id!==project.id)return p;
     const nextVotes={...(p.votes||{})};
     delete nextVotes[requestId];
     return {
      ...p,
      joinRequests:(p.joinRequests||[]).filter(x=>x.id!==requestId),
      votes:nextVotes
     };
    }));
    if(result.invite){
     const mappedInv=mapServerInvite(result.invite,user);
     setInbox(prev=>[mappedInv,...prev.filter(x=>x.id!==mappedInv.id)]);
    }
    loadProjectMessages(project.id,token,true);
    notify(`Majority approved! Team invitation sent to ${result.candidate?.username||'candidate'}.`);
   }else if(result?.outcome==='approved'){
    const winner=result.selected;
    const updatedTeam=result.team;
    setProjects(prev=>prev.map(p=>{
     if(p.id!==project.id)return p;
     const jr=p.joinRequests?.find(x=>x.id===requestId);
     const nextMembers=updatedTeam?.members?.length
      ? normalizeUniqueTeamMembers(updatedTeam.members)
      : dedupeById([...p.members,normalizePerson(winner||jr?.person)].filter(Boolean));
     const nextVotes={...(p.votes||{})};
     delete nextVotes[requestId];
     return {
      ...p,
      members:nextMembers,
      teamProfile:updatedTeam?.teamProfile||computeTeamProfile(nextMembers),
      joinRequests:(p.joinRequests||[]).filter(x=>x.id!==requestId),
      votes:nextVotes
     };
    }));
    loadProjectMessages(project.id,token,true);
    loadAvailablePeople(token,true);
    notify(`${winner?.username||'New member'} joined the team by majority vote! Combined team roles updated.`);
   }else if(result?.outcome==='rejected'){
    setProjects(prev=>prev.map(p=>{
     if(p.id!==project.id)return p;
     const nextVotes={...(p.votes||{})};
     delete nextVotes[requestId];
     return {...p,joinRequests:(p.joinRequests||[]).filter(x=>x.id!==requestId),votes:nextVotes};
    }));
    loadProjectMessages(project.id,token,true);
    notify(`Vote closed for ${result.candidate?.username||'candidate'} — majority not reached.`);
   }else if(result?.outcome==='unavailable'){
    setProjects(prev=>prev.map(p=>{
     if(p.id!==project.id)return p;
     const nextVotes={...(p.votes||{})};
     delete nextVotes[requestId];
     return {...p,joinRequests:(p.joinRequests||[]).filter(x=>x.id!==requestId),votes:nextVotes};
    }));
    loadProjectMessages(project.id,token,true);
    notify(`${result.candidate?.username||'That candidate'} is unavailable or blocked.`);
   }else{
    setProjects(prev=>prev.map(p=>{
     if(p.id!==project.id)return p;
     const nextVotes={...(p.votes||{}),[requestId]:result?.votes||{...(p.votes?.[requestId]||{}),[user.id]:approve}};
     return {...p,votes:nextVotes};
    }));
    const t=result?.tally;
    notify(t
     ? `Your ${approve?'Yes':'No'} vote was saved (${t.yes}/${t.needed} yes needed · ${t.voted}/${t.total} voted).`
     : 'Your vote was saved. Waiting for teammates.');
   }
  }catch(err){
   notify(err.message||'Vote was not saved.');
  }finally{
   setVoteBusyId(null);
  }
 };

 const addDemoJoinRequest=()=>{
  const candidate=available.find(p=>!project.members.some(m=>m.id===p.id)&&!(project.joinRequests||[]).some(j=>j.person?.id===p.id));
  if(!candidate)return notify('No available sample members remain.');
  const request={id:crypto.randomUUID(),origin:'applicant',person:candidate};
  setProjects(prev=>prev.map(p=>p.id===project.id?{...p,joinRequests:[...(p.joinRequests||[]),request]}:p));
  appendDemoProjectSystemMessage(project.id,`${candidate.username} asked to join the team. Vote in My project.`);
 };

 const showReport=()=>{setReportText('');setModal('report');};
 const submitReport=async()=>{
  if(reportText.trim().length<10)return notify('Add a little more detail.');
  if(token&&selected?.id){try{await api('/reports',{method:'POST',token,body:{reportedId:selected.id,reason:reportText.trim()}});}catch{}}
  setModal('');
  notify('Report submitted. Thanks for helping keep the community respectful.');
 };

 const nav=[
  ['suggestions','Suggestions'],
  ['teams','Team suggestions'],
  ['search','Search people'],
  ['invites','Invitations'],
  ['project','My project'],
  ['messages','Messages'],
  ['projects','Projects'],
  ['profile','My profile']
 ];

 const activeTeamProfile=useMemo(
  ()=>project?(project.teamProfile||computeTeamProfile(project.members||[])):null,
  [project]
 );

 const demoAvatarViewerPool=useMemo(()=>{
  const byId=new Map();
  const addCandidate=p=>{
   if(!p?.id||p.id===user?.id||byId.has(p.id))return;
   byId.set(p.id,{id:p.id,username:p.username||'Member',avatar_url:p.avatar_url||null,completedProjects:p.completedProjects||0});
  };
  people.forEach(addCandidate);
  SEED_TEAMS.forEach(t=>(t.members||[]).forEach(addCandidate));
  projects.forEach(p=>(p.members||[]).forEach(addCandidate));
  return [...byId.values()].sort((a,b)=>a.username.localeCompare(b.username));
 },[people,projects,user?.id]);

 const draftSkillAvg=averageSkillRating(draft.skills);
 const activeInviteList=useMemo(()=>{
  const base=inviteTab==='received'?receivedInvites:sentInvites;
  return inviteFilter==='all'?base:base.filter(i=>i.status===inviteFilter);
 },[inviteTab,inviteFilter,receivedInvites,sentInvites]);

 const composeCandidates=useMemo(()=>{
  const q=composeQuery.trim().toLowerCase();
  const base=activeAvailablePool.filter(p=>p.id!==user?.id&&!blockedIdSet.has(p.id));
  if(!q)return base.slice(0,25);
  return base.filter(p=>
   p.username.toLowerCase().includes(q)||
   (p.about||'').toLowerCase().includes(q)||
   (p.skills||[]).some(s=>s.role.toLowerCase().includes(q))
  ).slice(0,25);
 },[activeAvailablePool,composeQuery,user?.id,blockedIdSet]);

 const nominateCandidates=useMemo(()=>{
  if(!project)return [];
  const memberIds=new Set((project.members||[]).map(m=>m.id));
  const waitingIds=new Set((project.joinRequests||[]).map(j=>j.person?.id).filter(Boolean));
  const q=nominateQuery.trim().toLowerCase();
  const tp=activeTeamProfile||computeTeamProfile(project.members||[]);
  const rows=activeAvailablePool
   .filter(p=>p.id!==user?.id&&!memberIds.has(p.id)&&!blockedIdSet.has(p.id))
   .filter(p=>!q||
    p.username.toLowerCase().includes(q)||
    (p.about||'').toLowerCase().includes(q)||
    (p.skills||[]).some(s=>s.role.toLowerCase().includes(q))
   )
   .map(p=>{
    const match=token&&p.teamFit?p.teamFit:evaluateTeamMatch(p,tp);
    const hasConflict=Boolean(match.hasConflict)||match.reason==='team_prohibits_user_role'||match.reason==='user_prohibits_team_required'||match.reason==='user_prohibits_team_offered';
    const conflictText=match.reason==='team_prohibits_user_role'
     ? `Holds team-prohibited role (${(match.conflicts||[]).join(', ')})`
     : match.reason==='user_prohibits_team_required'
      ? `Prohibits team required role (${(match.conflicts||[]).join(', ')})`
      : match.reason==='user_prohibits_team_offered'
       ? `Prohibits team offered role (${(match.conflicts||[]).join(', ')})`
       : '';
    return {person:p,match,hasConflict,conflictText,inQueue:waitingIds.has(p.id)};
   })
   .filter(row=>!nominateHideConflicts||!row.hasConflict);
  rows.sort((a,b)=>{
   if(a.hasConflict!==b.hasConflict)return a.hasConflict?1:-1;
   const ar=a.match?.fillsRequired?2:(a.match?.eligible?1:0);
   const br=b.match?.fillsRequired?2:(b.match?.eligible?1:0);
   if(br!==ar)return br-ar;
   return byRating(a.person,b.person)||a.person.username.localeCompare(b.person.username);
  });
  return rows.slice(0,40);
 },[project,activeAvailablePool,user?.id,blockedIdSet,nominateQuery,nominateHideConflicts,activeTeamProfile,token]);

 const waitingVoteCount=(project?.joinRequests?.length||0)+(project?.kickProposals?.length||0);
 const pendingRatingsTotal=useMemo(()=>{
  if(!user)return 0;
  return projects.reduce((sum,p)=>{
   if(token)return sum+(p.pendingRatingCount||0);
   const cls=computeDemoRatingClassification(p);
   return sum+cls.ratable.filter(t=>!(p.myRatings||{})[t.id]).length;
  },0);
 },[projects,token,user]);

 if(view==='auth'){
  return (
   <div className="auth-shell">
    <ThemePicker theme={theme} onChange={setTheme} className="auth-theme-toggle"/>
    <section className="auth-card">
     <div className="brand"><BrandMark/><span>ProjectCrew</span></div>
     <div className="eyebrow">Find people who fit your project</div>
     <h1>{authMode==='signup'?'Make things together.':'Welcome back.'}</h1>
     <p className="muted">{authMode==='signup'?'Create your account and jump straight into setting up your roles and ratings. Only your username is shown publicly.':'Sign in with your email and password.'}</p>
     <div className="auth-tabs" role="tablist">
      <button type="button" className={authMode==='signup'?'active':''} onClick={()=>switchAuthMode('signup')}>Create account</button>
      <button type="button" className={authMode==='login'?'active':''} onClick={()=>switchAuthMode('login')}>Sign in</button>
     </div>
     {authFeedback&&<div className={`auth-alert ${authFeedback.kind}`} role="status">{authFeedback.text}</div>}
     <form onSubmit={authenticate}>
      {authMode==='signup'&&<label>Username<input value={username} onChange={e=>setUsername(e.target.value)} placeholder="Public display name (3–24 chars)" autoComplete="username" required/></label>}
      <label>Email<input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" required/></label>
      <label>Password<input type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder={authMode==='signup'?'At least 10 characters':'Your password'} autoComplete={authMode==='signup'?'new-password':'current-password'} required/></label>
      <button className="button full" disabled={authBusy}>{authBusy?(authMode==='signup'?'Creating account...':'Signing in...'):(authMode==='signup'?'Create account':'Sign in')}</button>
     </form>
     <div className="divider">or</div>
     <button type="button" className="button light full" onClick={startDemo}>Try the interactive demo</button>
     <small className="safe-note">Never include your address, phone number, password, or other private details in a public profile. Sessions stay in browser memory.</small>
    </section>
    {notice&&<div className="toast">{notice}</div>}
   </div>
  );
 }

 return (
  <div className="app">
   <aside className="sidebar">
    <div className="brand"><BrandMark/><span>ProjectCrew</span></div>
    <div className="navlabel">Workspace</div>
    <nav className="nav" aria-label="Workspace navigation">
     {nav.map(([key,title])=>(
      <button
       type="button"
       key={key}
       aria-current={view===key?'page':undefined}
       className={view===key?'active':''}
       onClick={()=>{
        if(!user.profileComplete)return notify('Finish your profile before exploring ProjectCrew.');
        if(key==='project'&&!project)return notify('No active project yet.');
        if(key==='messages'&&project&&(!selectedThread||!threads.some(t=>t.id===selectedThread))){openProjectChat();return;}
        navigateTo(key);
       }}
      >
       <span>{title}</span>
       {key==='invites'&&pendingReceivedCount>0&&<span className="nav-badge" aria-label={`${pendingReceivedCount} pending invitations`}>{pendingReceivedCount}</span>}
       {key==='teams'&&!project&&allSuggestedTeams.length>0&&<span className="nav-badge subtle-badge" aria-label={`${allSuggestedTeams.length} recommended teams`}>{allSuggestedTeams.length}</span>}
       {key==='project'&&waitingVoteCount>0&&<span className="nav-badge" aria-label={`${waitingVoteCount} waiting team votes`}>{waitingVoteCount}</span>}
       {key==='projects'&&pendingRatingsTotal>0&&<span className="nav-badge subtle-badge" aria-label={`${pendingRatingsTotal} pending teammate ratings`}>{pendingRatingsTotal}</span>}
      </button>
     ))}
    </nav>
    <div className="sidebar-user">
     <button type="button" className="avatar-btn" title="Open your profile" onClick={()=>user.profileComplete&&navigateTo('profile')}>
      <UserAvatar person={user} className="avatar"/>
     </button>
     <div>
      <strong>{user.username}</strong>
      <small>
       {isNewcomerProfile(user)
        ? `Newcomer (${getRatedProjectsCount(user)}/${MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} rated)`
        : `★ ${shownRating(user)}`}  |  {user.completedProjects} projects
      </small>
     </div>
     <button type="button" className="logout" title="Sign out" onClick={signOut}>Sign out</button>
    </div>
   </aside>

   <main className="main">
    <header className="topbar">
     <div className="crumb">Workspace&nbsp; / &nbsp;<b>{nav.find(x=>x[0]===view)?.[1]||'Profile setup'}</b></div>
     <div className="top-pills">
      {isNewcomerProfile(user)
       ? <span className="newcomer-top-pill" title="Your self-assessed ratings are used privately for matching until you receive ratings from 3 projects">Newcomer · {getRatedProjectsCount(user)}/{MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} rated</span>
       : <span>Rating: ★ {shownRating(user)}</span>}
      {project&&<span className="busy-pill">On a project</span>}
      <ThemePicker theme={theme} onChange={setTheme}/>
     </div>
    </header>

    {view==='profileSetup'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">Profile setup</div>
        <h1>Set up your profile.</h1>
        <p>Choose your roles with a 1 to 5 star self-assessed rating, then configure the roles you are looking for.</p>
       </div>
      </div>
      <section className="panel setup">
       <RoleRows
        value={draft.skills}
        onChange={v=>setDraft(d=>({...d,skills:v}))}
        label="What roles can you contribute?"
        hint="Add each role you can take on and rate your own skill level from 1 to 5 stars."
        mode="skill"
       />
       <LookingForEditor
        required={draft.requirements}
        optional={draft.optionalRequirements}
        prohibited={draft.prohibitedRoles}
        onRequiredChange={v=>setDraft(d=>({...d,requirements:v}))}
        onOptionalChange={v=>setDraft(d=>({...d,optionalRequirements:v}))}
        onProhibitedChange={v=>setDraft(d=>({...d,prohibitedRoles:v}))}
       />
       <label className="about-label">
        About you <span>Optional</span>
        <textarea maxLength={500} value={draft.about} onChange={e=>setDraft(d=>({...d,about:e.target.value}))} placeholder="A few lines about what you enjoy making."/>
       </label>
       <div className="baseline-note">
        {draftSkillAvg!==null
         ? <>Private matching rating preview: <b>★ {draftSkillAvg.toFixed(1)} / 5</b> — averaged from your {draft.skills.length} self-assessed {draft.skills.length===1?'role':'roles'}. <b>Hidden from other users:</b> everyone sees a <b>Newcomer</b> tag until you receive teammate ratings from {MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} different projects, while the server uses your self-assessed rating for matchmaking.</>
         : <>Your self-assessed skill ratings are used privately by the server for matchmaking and stay hidden from other users. Others see a <b>Newcomer</b> tag until you receive teammate ratings from {MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} different projects.</>}
       </div>
       <button className="button" onClick={saveProfile}>Save profile</button>
      </section>
     </>
    )}

    {view==='suggestions'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">Complementary suggestions</div>
        <h1>People who need what you do.</h1>
        <p>Suggestions require all listed required roles in both directions, exclude prohibited roles at any skill level, and boost matches with optional roles.</p>
       </div>
       <div className="actions">
        <button className="button ghost" onClick={()=>openProfileEditor(user)}>Edit profile</button>
        <button className="button light" onClick={()=>openInvites('received')}>
         Invitations{pendingReceivedCount>0?` (${pendingReceivedCount})`:''}
        </button>
       </div>
      </div>
      {pendingReceivedCount>0&&(
       <div className="invite-banner">
        <div>
         <b>{pendingReceivedCount} {pendingReceivedCount===1?'invitation is':'invitations are'} waiting for your reply</b>
         <span className="muted">Accept to start a project, chat first, or pass.</span>
        </div>
        <button className="button small" onClick={()=>openInvites('received')}>Review invitations</button>
       </div>
      )}
      <div className="noticebar looking-notice">
       <div className="notice-group">
        <b>Required</b>
        {user.requirements.length
         ? user.requirements.map(r=><span className="tag need role-star-tag" key={r.role}>{r.role} <StarIcon filled size={11}/> {clampStars(r.minRating,1)}+</span>)
         : <span className="muted">Add required roles to get reciprocal suggestions.</span>}
       </div>
       {(user.optionalRequirements||[]).length>0&&(
        <div className="notice-group">
         <b>Optional</b>
         {user.optionalRequirements.map(r=><span className="tag optional role-star-tag" key={r.role}>{r.role} <StarIcon filled size={11}/> {clampStars(r.minRating,1)}+</span>)}
        </div>
       )}
       {(user.prohibitedRoles||[]).length>0&&(
        <div className="notice-group">
         <b>Prohibited</b>
         {user.prohibitedRoles.map(role=><span className="tag prohibited" key={role}>{role}</span>)}
        </div>
       )}
      </div>
      {project
       ? <div className="empty"><b>You're already working on a project.</b>You'll appear in suggestions after it ends. Use Search people to invite someone to your active team.</div>
       : peopleToSuggest.length
        ? <div className="people-grid">{peopleToSuggest.map(p=>(
           <PersonCard
            key={p.id}
            person={p}
            matched={p.coverage??matches(user.requirements,p.skills)}
            total={user.requirements.length}
            optionalMatched={p.optionalMatched??matches(user.optionalRequirements||[],p.skills)}
            optionalTotal={(user.optionalRequirements||[]).length}
            highlightRequired={user.requirements}
            highlightOptional={user.optionalRequirements||[]}
            inviteState={getInviteStateForPerson(p.id)}
            onOpenInvites={openInvites}
            onOpen={openProfile}
            onInvite={invitePerson}
           />
          ))}</div>
        : <div className="empty"><b>No reciprocal matches yet.</b><p className="muted">Try Open Search to browse and invite any available member, even when roles don't match both ways.</p><button className="button light small" onClick={()=>navigateTo('search')}>Open Search people</button></div>}
     </>
    )}

    {view==='search'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">Open search</div>
        <h1>Search available people.</h1>
        <p>Find teammates by name, role, bio, rating, and required, optional, or prohibited skills.</p>
       </div>
       <div className="actions">
        {((user.requirements||[]).length>0||(user.optionalRequirements||[]).length>0||(user.prohibitedRoles||[]).length>0)&&(
         <button type="button" className="button light small" onClick={applyProfileFiltersToSearch}>Use my profile filters</button>
        )}
        {token&&(
         <button type="button" className="button ghost small" disabled={searchLoading} onClick={()=>loadFilteredSearch(token)}>
          {searchLoading?'Refreshing...':'Refresh'}
         </button>
        )}
       </div>
      </div>

      {project&&(
       <div className="invite-banner team-mode-banner">
        <div>
         <b>Team invite mode · {project.name}</b>
         <span className="muted">Invitations you send here ask available members to join your current project (majority team vote).</span>
        </div>
        <button type="button" className="button ghost small" onClick={()=>navigateTo('project')}>Back to project</button>
       </div>
      )}

      <section className="panel search-shell">
       <div className="search-toolbar">
        <div className="search-input-box">
         <svg className="role-search-icon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" strokeWidth="2"/>
          <path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
         </svg>
         <input
          type="text"
          className="search-text-input"
          aria-label="Search people by username, role, or bio"
          placeholder="Search by username, role, or bio..."
          value={searchQuery}
          onChange={e=>setSearchQuery(e.target.value)}
         />
         {searchQuery&&(
          <button type="button" className="role-search-clear" aria-label="Clear search query" onClick={()=>setSearchQuery('')}>×</button>
         )}
        </div>
        <div className="search-controls">
         <select
          className="search-select"
          aria-label="Minimum profile rating"
          value={searchMinRating}
          onChange={e=>setSearchMinRating(Number(e.target.value))}
         >
          <option value={0}>Any rating</option>
          <option value={2}>2.0★+ rating</option>
          <option value={3}>3.0★+ rating</option>
          <option value={3.5}>3.5★+ rating</option>
          <option value={4}>4.0★+ rating</option>
          <option value={4.5}>4.5★+ rating</option>
         </select>
         <select
          className="search-select"
          aria-label="Sort results"
          value={searchSort}
          onChange={e=>setSearchSort(e.target.value)}
         >
          <option value="match">Sort: Best match</option>
          <option value="rating">Sort: Highest rating</option>
          <option value="projects">Sort: Most projects</option>
          <option value="name">Sort: Name A–Z</option>
         </select>
         <button
          type="button"
          className={filtersOpen?'button light small':'button ghost small'}
          onClick={()=>setFiltersOpen(v=>!v)}
         >
          {filtersOpen?'Hide role filters':'Role filters'}{roleFilterCount>0?` (${roleFilterCount})`:''}
         </button>
        </div>
       </div>

       {filtersOpen&&(
        <div className="search-filters-body">
         <LookingForEditor
          layout="grid"
          title=""
          subtitle=""
          required={searchNeeds}
          optional={searchOptional}
          prohibited={searchProhibited}
          onRequiredChange={setSearchNeeds}
          onOptionalChange={setSearchOptional}
          onProhibitedChange={setSearchProhibited}
         />
         <div className="search-filter-foot">
          {searchNeeds.length>1?(
           <div className="match-mode-toggle" role="group" aria-label="Required role matching rule">
            <button type="button" className={!searchMatchAll?'active':''} onClick={()=>setSearchMatchAll(false)}>Match any required</button>
            <button type="button" className={searchMatchAll?'active':''} onClick={()=>setSearchMatchAll(true)}>Match all required</button>
           </div>
          ):<span className="tiny-muted">Prohibited roles exclude members regardless of their star rating.</span>}
          {hasSearchFilters&&(
           <button type="button" className="textbtn" onClick={resetSearchFilters}>Reset all filters</button>
          )}
         </div>
        </div>
       )}
      </section>

      {hasSearchFilters&&(
       <div className="active-filters-bar" aria-label="Active search filters">
        <span className="active-filters-label">Active:</span>
        {searchQuery.trim()&&(
         <span className="filter-pill">
          “{searchQuery.trim()}”
          <button type="button" aria-label="Remove text filter" onClick={()=>setSearchQuery('')}>×</button>
         </span>
        )}
        {searchMinRating>0&&(
         <span className="filter-pill">
          {searchMinRating.toFixed(1)}★+ profile
          <button type="button" aria-label="Remove minimum rating filter" onClick={()=>setSearchMinRating(0)}>×</button>
         </span>
        )}
        {searchNeeds.map(r=>(
         <span className="filter-pill need" key={'req-'+r.role}>
          Req: {r.role} {clampStars(r.minRating,1)}★+
          <button type="button" aria-label={`Remove required role ${r.role}`} onClick={()=>setSearchNeeds(list=>list.filter(x=>x.role!==r.role))}>×</button>
         </span>
        ))}
        {searchOptional.map(r=>(
         <span className="filter-pill optional" key={'opt-'+r.role}>
          Opt: {r.role} {clampStars(r.minRating,1)}★+
          <button type="button" aria-label={`Remove optional role ${r.role}`} onClick={()=>setSearchOptional(list=>list.filter(x=>x.role!==r.role))}>×</button>
         </span>
        ))}
        {searchProhibited.map(role=>(
         <span className="filter-pill prohibited" key={'pro-'+role}>
          Not: {role}
          <button type="button" aria-label={`Remove prohibited role ${role}`} onClick={()=>setSearchProhibited(list=>list.filter(x=>x!==role))}>×</button>
         </span>
        ))}
        <button type="button" className="textbtn" onClick={resetSearchFilters}>Clear all</button>
       </div>
      )}

      {searchError&&<div className="auth-alert error" role="alert">{searchError}</div>}

      <div className="search-results-head">
       <h2>Available people</h2>
       <div className="results-meta">
        <span>
         {searchLoading&&!searched.length
          ? 'Loading members...'
          : `Showing ${searched.length} of ${searchStats.totalAvailable} available`}
        </span>
        {searchStats.excludedByProhibited>0&&(
         <span className="excluded-pill">
          {searchStats.excludedByProhibited} excluded by prohibited roles
         </span>
        )}
       </div>
      </div>

      {searchLoading&&!searched.length?(
       <div className="people-grid">
        {[1,2,3].map(n=><div className="panel skeleton-card" key={n} aria-hidden="true"/>)}
       </div>
      ):searched.length?(
       <div className="people-grid">
        {searched.map(p=>(
         <PersonCard
          key={p.id}
          person={p}
          matched={searchNeeds.length?p.coverage:undefined}
          total={searchNeeds.length}
          optionalMatched={p.optionalMatched}
          optionalTotal={searchOptional.length}
          highlightRequired={searchNeeds}
          highlightOptional={searchOptional}
          inviteState={getInviteStateForPerson(p.id)}
          onOpenInvites={openInvites}
          isTeamInvite={Boolean(project)}
          isWaitingVote={Boolean(project&&(project.joinRequests||[]).some(j=>j.person?.id===p.id))}
          onNominate={project?nominatePerson:undefined}
          onOpen={openProfile}
          onInvite={invitePerson}
         />
        ))}
       </div>
      ):(
       <div className="empty">
        <b>{hasSearchFilters?'No matching members found.':'No available members right now.'}</b>
        <p className="muted">
         {searchStats.excludedByProhibited>0
          ? `${searchStats.excludedByProhibited} otherwise matching ${searchStats.excludedByProhibited===1?'member was':'members were'} hidden because of your prohibited roles.`
          : hasSearchFilters
           ? 'Try lowering a minimum star rating, switching to "Match any required", or clearing a filter.'
           : 'As more people finish their profiles, they will appear here ready to collaborate.'}
        </p>
        {hasSearchFilters&&<button type="button" className="button light small" onClick={resetSearchFilters}>Reset all filters</button>}
       </div>
      )}
     </>
    )}

    {view==='invites'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">Invitations</div>
        <h1>Manage your invitations.</h1>
        <p>Send project invitations, review who invited you, chat first before committing, and track replies.</p>
       </div>
       <div className="actions">
        {token&&(
         <button type="button" className="button ghost small" disabled={invitesLoading} onClick={()=>loadInvites(token,user)}>
          {invitesLoading?'Refreshing...':'Refresh'}
         </button>
        )}
        <button type="button" className="button small" onClick={openComposeInvite}>+ Send invitation</button>
       </div>
      </div>

      <div className="invite-stats">
       <div className="stat-tile">
        <strong>{pendingReceivedCount}</strong>
        <span>Incoming pending</span>
       </div>
       <div className="stat-tile">
        <strong>{pendingSentCount}</strong>
        <span>Sent pending</span>
       </div>
       <div className="stat-tile">
        <strong>{acceptedInviteCount}</strong>
        <span>Accepted</span>
       </div>
       <div className="stat-tile">
        <strong>{chatOnlyInviteCount}</strong>
        <span>Chat first</span>
       </div>
      </div>

      <div className="invite-controls">
       <div className="seg-tabs" role="tablist" aria-label="Invitation direction">
        <button
         type="button"
         role="tab"
         aria-selected={inviteTab==='received'}
         className={inviteTab==='received'?'active':''}
         onClick={()=>{setInviteTab('received');setInviteFilter('all');}}
        >
         Received ({receivedInvites.length})
         {pendingReceivedCount>0&&<em className="tab-dot">{pendingReceivedCount}</em>}
        </button>
        <button
         type="button"
         role="tab"
         aria-selected={inviteTab==='sent'}
         className={inviteTab==='sent'?'active':''}
         onClick={()=>{setInviteTab('sent');setInviteFilter('all');}}
        >
         Sent ({sentInvites.length})
        </button>
       </div>
       <div className="status-filters" role="group" aria-label="Filter by status">
        {[['all','All'],['pending','Pending'],['accepted','Accepted'],['chat_only','Chat first'],['passed','Passed']].map(([key,label])=>(
         <button
          key={key}
          type="button"
          className={inviteFilter===key?'status-chip active':'status-chip'}
          onClick={()=>setInviteFilter(key)}
         >
          {label}
         </button>
        ))}
       </div>
      </div>

      {invitesLoading&&!activeInviteList.length?(
       <div className="empty"><b>Loading invitations...</b></div>
      ):activeInviteList.length?(
       <div className="invite-list">
        {activeInviteList.map(inv=>{
         const isReceived=inviteTab==='received';
         const otherName=isReceived?inv.sender:inv.recipient;
         const otherId=isReceived?inv.senderId:inv.recipientId;
         const otherProfile=(isReceived?inv.senderProfile:inv.recipientProfile)||personById(otherId);
         const isPending=inv.status==='pending';
         const statusLabel=INVITE_STATUS_LABELS[inv.status]||inv.status;
         const sourceLabel=inv.approvedProposal?'Approved team proposal':(INVITE_SOURCE_LABELS[inv.source]||'Direct');
         return (
          <article className={`panel invite-row-card status-${inv.status}`} key={inv.id}>
           <div className="invite-row-top">
            <button
             type="button"
             className="invite-person-btn"
             disabled={!otherProfile}
             onClick={()=>otherProfile&&openProfile(otherProfile)}
            >
             <UserAvatar person={otherProfile} name={otherName||'Member'} className="person-avatar"/>
             <span>
              <span className="invite-person-name">
               <b>{otherName||'Member'}</b>
               {otherProfile&&(
                isNewcomerProfile(otherProfile)||!shownPublicRating(otherProfile)
                 ? <><NewcomerBadge/><span className="tiny-muted">· {otherProfile.completedProjects||0} proj</span></>
                 : <span className="invite-mini-rating"><StarIcon filled size={11}/> {shownPublicRating(otherProfile)} · {otherProfile.completedProjects||0} proj</span>
               )}
              </span>
              <span className="invite-meta-line">
               {isReceived?'Invited you':'You invited'} · {sourceLabel}
               {inv.createdAt?` · ${formatRelativeTime(inv.createdAt)}`:''}
              </span>
             </span>
            </button>
            <span className={`invite-status-badge status-${inv.status}`}>{statusLabel}</span>
           </div>

           {otherProfile?.skills?.length>0&&(
            <div className="tags invite-skill-tags">
             {otherProfile.skills.slice(0,4).map(s=>(
              <span className="tag role-star-tag" key={s.role}>
               {s.role}
              </span>
             ))}
             {otherProfile.skills.length>4&&<span className="tag tag-more">+{otherProfile.skills.length-4}</span>}
            </div>
           )}

           <div className="invite-idea-box">
            <span className="invite-idea-label">Project idea</span>
            <p>{inv.idea}</p>
           </div>

           <div className="invite-row-foot">
            {otherProfile
             ? <button type="button" className="textbtn" onClick={()=>openProfile(otherProfile)}>View full profile</button>
             : <span className="tiny-muted">{inv.projectId?'Team invite':'1-on-1 project invite'}</span>}
            <div className="actions">
             {isReceived&&isPending&&(
              <>
               <button type="button" className="button ghost small" disabled={respondingId===inv.id} onClick={()=>respond(inv,'pass')}>Pass</button>
               <button type="button" className="button light small" disabled={respondingId===inv.id} onClick={()=>respond(inv,'chat')}>Chat first</button>
               <button type="button" className="button small" disabled={respondingId===inv.id} onClick={()=>respond(inv,'accept')}>
                {respondingId===inv.id?'Saving...':(inv.projectId?(inv.approvedProposal?'Accept & join team':'Request to join'):'Accept & start')}
               </button>
              </>
             )}
             {!isReceived&&isPending&&(
              <span className="invite-pending-note">Awaiting recipient reply</span>
             )}
             {inv.status==='accepted'&&(
              <button type="button" className="button small" onClick={()=>takeOutgoingInvite(inv.id)}>Open project</button>
             )}
             {inv.status==='chat_only'&&(
              <>
               {isReceived&&(
                <>
                 <button type="button" className="button ghost small" disabled={respondingId===inv.id} onClick={()=>respond(inv,'pass')}>Pass</button>
                 <button type="button" className="button small" disabled={respondingId===inv.id} onClick={()=>respond(inv,'accept')}>
                  {respondingId===inv.id?'Saving...':(inv.projectId?(inv.approvedProposal?'Accept & join team':'Request to join'):'Accept & start')}
                 </button>
                </>
               )}
               <button type="button" className="button light small" onClick={()=>openInviteChat(inv)}>Open chat</button>
              </>
             )}
            </div>
           </div>
          </article>
         );
        })}
       </div>
      ):(
       <div className="empty">
        <b>
         {inviteFilter!=='all'
          ? `No ${INVITE_STATUS_LABELS[inviteFilter]?.toLowerCase()||inviteFilter} invitations.`
          : inviteTab==='received'
           ? 'No received invitations yet.'
           : 'You haven’t sent any invitations yet.'}
        </b>
        <p className="muted">
         {inviteTab==='received'
          ? 'Keep your profile roles and Looking for preferences sharp so teammates can find and invite you.'
          : 'Browse available teammates in Search people or click Send invitation to pitch an idea directly.'}
        </p>
        <div className="actions center-actions">
         {inviteFilter!=='all'
          ? <button type="button" className="button light small" onClick={()=>setInviteFilter('all')}>Show all</button>
          : <>
             <button type="button" className="button light small" onClick={()=>navigateTo('search')}>Search people</button>
             <button type="button" className="button small" onClick={openComposeInvite}>+ Send invitation</button>
            </>}
        </div>
       </div>
      )}
     </>
    )}

    {view==='teams'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">Team matchmaking</div>
        <h1>Recommended teams for you.</h1>
        <p>Only conflict-free teams where you want at least one role they offer and bring a role they require (or optionally want).</p>
       </div>
       <div className="actions">
        <button type="button" className="button ghost small" onClick={()=>openProfileEditor(user)}>Edit profile</button>
        {token&&(
         <button type="button" className="button light small" disabled={teamsLoading} onClick={()=>loadTeamSuggestions(token)}>
          {teamsLoading?'Refreshing...':'Refresh'}
         </button>
        )}
       </div>
      </div>

      <div className="noticebar looking-notice">
       <div className="notice-group">
        <b>Your roles</b>
        {user.skills.length
         ? user.skills.map(s=><span className="tag role-star-tag" key={s.role}>{s.role} <StarIcon filled size={11}/> {clampStars(s.selfRating,3)}/5</span>)
         : <span className="muted">Add your roles to match teams.</span>}
       </div>
       <div className="notice-group">
        <b>Looking for</b>
        {(user.requirements.length||(user.optionalRequirements||[]).length)?(
         <>
          {user.requirements.map(r=><span className="tag need role-star-tag" key={'r-'+r.role}>{r.role} <StarIcon filled size={11}/> {clampStars(r.minRating,1)}+</span>)}
          {(user.optionalRequirements||[]).map(r=><span className="tag optional role-star-tag" key={'o-'+r.role}>{r.role} <StarIcon filled size={11}/> {clampStars(r.minRating,1)}+ (opt)</span>)}
         </>
        ):<span className="muted">Add at least one required or optional role so we know what you want from a team.</span>}
       </div>
       {(user.prohibitedRoles||[]).length>0&&(
        <div className="notice-group">
         <b>You prohibit</b>
         {user.prohibitedRoles.map(role=><span className="tag prohibited" key={role}>{role}</span>)}
        </div>
       )}
      </div>

      {teamsError&&<div className="auth-alert error" role="alert">{teamsError}</div>}

      {project?(
       <div className="empty">
        <b>You're currently on an active team ({project.name}).</b>
        <p className="muted">Team recommendations appear when you're looking to join a new crew. Open My project to inspect your team's combined offered, required, optional, and prohibited roles.</p>
        <button type="button" className="button light small" onClick={()=>navigateTo('project')}>Open My project</button>
       </div>
      ):(
       <>
        {teamMatchStats&&teamMatchStats.totalActiveTeams>0&&(
         <div className="team-match-summary">
          <span><b>{teamMatchStats.matchedCount}</b> of <b>{teamMatchStats.totalActiveTeams}</b> active {teamMatchStats.totalActiveTeams===1?'team':'teams'} matched</span>
          {teamMatchStats.hiddenByTeamProhibited>0&&(
           <span className="excluded-pill">{teamMatchStats.hiddenByTeamProhibited} hidden (team prohibits your role)</span>
          )}
          {teamMatchStats.hiddenByUserProhibitsRequired>0&&(
           <span className="excluded-pill">{teamMatchStats.hiddenByUserProhibitsRequired} hidden (you prohibit team's required role)</span>
          )}
          {teamMatchStats.hiddenByUserProhibitsOffered>0&&(
           <span className="excluded-pill">{teamMatchStats.hiddenByUserProhibitsOffered} hidden (you prohibit team's offered role)</span>
          )}
          {teamMatchStats.hiddenByNoMutualFit>0&&(
           <span className="muted-pill">{teamMatchStats.hiddenByNoMutualFit} without mutual role fit</span>
          )}
         </div>
        )}

        {allSuggestedTeams.length>0&&(
         <div className="team-filter-bar">
          <div className="status-filters" role="group" aria-label="Filter recommended teams">
           <button type="button" className={teamFilterMode==='all'?'status-chip active':'status-chip'} onClick={()=>setTeamFilterMode('all')}>
            All matches ({allSuggestedTeams.length})
           </button>
           <button type="button" className={teamFilterMode==='required'?'status-chip active':'status-chip'} onClick={()=>setTeamFilterMode('required')}>
            Fills required ({allSuggestedTeams.filter(t=>t.match?.fillsRequired).length})
           </button>
           <button type="button" className={teamFilterMode==='optional'?'status-chip active':'status-chip'} onClick={()=>setTeamFilterMode('optional')}>
            Fills optional ({allSuggestedTeams.filter(t=>!t.match?.fillsRequired).length})
           </button>
          </div>
          <span className="tiny-muted">Sorted by required role fit, offered matches, optional bonus, then team rating</span>
         </div>
        )}

        {teamsLoading&&!allSuggestedTeams.length?(
         <div className="people-grid">
          {[1,2].map(n=><div className="panel skeleton-card" key={n} aria-hidden="true"/>)}
         </div>
        ):filteredSuggestedTeams.length?(
         <div className="teams-grid">
          {filteredSuggestedTeams.map(team=>(
           <TeamCard
            key={team.id}
            team={team}
            busy={joinBusyId===team.id}
            onOpenTeam={openTeamModal}
            onOpenMember={openProfile}
            onRequestJoin={requestJoinTeam}
            onWithdrawJoin={withdrawJoinRequest}
           />
          ))}
         </div>
        ):(
         <div className="empty">
          <b>
           {teamFilterMode!=='all'&&allSuggestedTeams.length>0
            ? `No teams in the "${teamFilterMode}" filter.`
            : teamMatchStats?.totalActiveTeams===0
             ? 'No active teams formed yet.'
             : 'No conflict-free matching teams right now.'}
          </b>
          <p className="muted">
           {teamMatchStats?.totalActiveTeams===0
            ? 'Teams are automatically formed whenever someone accepts a project invitation. Invite a teammate to start the first team!'
            : 'A team appears only when neither side prohibits the other’s offered or required roles, you want at least one role they offer, and you have a required or optional role they need.'}
          </p>
          <div className="actions center-actions">
           {teamFilterMode!=='all'&&allSuggestedTeams.length>0
            ? <button type="button" className="button light small" onClick={()=>setTeamFilterMode('all')}>Show all matches</button>
            : <>
               <button type="button" className="button light small" onClick={()=>openProfileEditor(user)}>Update my roles</button>
               <button type="button" className="button small" onClick={()=>navigateTo('search')}>Search people</button>
              </>}
          </div>
         </div>
        )}
       </>
      )}
     </>
    )}

    {view==='project'&&(project?(()=>{
     const totalMembers=project.members.length;
     const neededYes=Math.floor(totalMembers/2)+1;
     const activeMemberIds=new Set(project.members.map(m=>m.id));
     const closeVote=project.closeVote||evaluateCloseVotes({},project.members.map(m=>m.id));
     const myCloseVote=closeVote.votes?.[user.id]||null;
     const finishPct=totalMembers?Math.round((closeVote.completedCount/totalMembers)*100):0;
     const dissolvePct=totalMembers?Math.round((closeVote.dissolvedCount/totalMembers)*100):0;
     const kickThreshold=project.kickThreshold||kickVoteThreshold(totalMembers);
     const kickProposals=project.kickProposals||[];
     const formerMembers=(project.allMembers||[]).filter(m=>Boolean(m.leftAt)&&m.id!==user.id);
     const ratableFormerById=new Map((token?(project.ratableMembers||[]):computeDemoRatingClassification(project).ratable).map(m=>[m.id,m]));
     const activePublicTeamRating=getPublicTeamRating(activeTeamProfile,project.members||[]);
     return (
      <>
       <div className="welcome">
        <div>
         <div className="eyebrow">
          Active team  |  {totalMembers} {totalMembers===1?'member':'members'}
          {activePublicTeamRating.avgRating!==null
           ? `  |  ★ ${activePublicTeamRating.avgRating.toFixed(1)} avg`
           : '  |  Newcomer team'}
         </div>
         <h1>{project.name}</h1>
         <p>{project.idea}</p>
        </div>
        <div className="actions">
         <button type="button" className="button" onClick={openProjectChat}>Project chat</button>
         <button type="button" className="button light" onClick={openNominateModal}>+ Add by vote</button>
         <button
          type="button"
          className={`button ${myCloseVote==='completed'?'vote-btn-yes-active':'ghost'}`}
          disabled={closeVoteBusy}
          onClick={()=>castFinishVote('completed')}
         >
          {myCloseVote==='completed'?`✓ Voted finish (${closeVote.completedCount}/${totalMembers})`:`Vote to finish (${closeVote.completedCount}/${totalMembers})`}
         </button>
         <button
          type="button"
          className={`button ${myCloseVote==='dissolved'?'vote-btn-no-active':'ghost'}`}
          disabled={closeVoteBusy}
          onClick={()=>castFinishVote('dissolved')}
         >
          {myCloseVote==='dissolved'?`✓ Voted dissolve (${closeVote.dissolvedCount}/${totalMembers})`:'Vote to dissolve'}
         </button>
         <button type="button" className="button ghost" onClick={()=>setModal('leaveConfirm')}>Leave project</button>
        </div>
       </div>

       <section className="panel governance-bar">
        <div className="sectionhead vote-head">
         <div>
          <h2>Project closure vote</h2>
          <p className="tiny-muted">A project closes immediately for everyone once <b>all {totalMembers} active {totalMembers===1?'member agrees':'members agree'}</b> (unanimous). Anyone can still leave on their own at any time.</p>
         </div>
         <div className="actions">
          {myCloseVote&&(
           <button type="button" className="textbtn" disabled={closeVoteBusy} onClick={()=>castFinishVote('cancel')}>Withdraw my vote</button>
          )}
          <span className="tag">{closeVote.completedCount}/{totalMembers} finish · {closeVote.dissolvedCount}/{totalMembers} dissolve</span>
         </div>
        </div>
        {(closeVote.completedCount>0||closeVote.dissolvedCount>0)&&(
         <div className="close-progress-grid">
          {closeVote.completedCount>0&&(
           <div className="vote-tally-row">
            <div className="vote-tally-label">
             <span><b>Finish project:</b> {closeVote.completedCount} of {totalMembers} agreed</span>
             <span>{finishPct}% (needs 100%)</span>
            </div>
            <div className="coveragebar"><i style={{width:`${finishPct}%`}}/></div>
           </div>
          )}
          {closeVote.dissolvedCount>0&&(
           <div className="vote-tally-row">
            <div className="vote-tally-label">
             <span><b>Dissolve group:</b> {closeVote.dissolvedCount} of {totalMembers} agreed</span>
             <span>{dissolvePct}% (needs 100%)</span>
            </div>
            <div className="coveragebar danger-bar"><i style={{width:`${dissolvePct}%`}}/></div>
           </div>
          )}
         </div>
        )}
        <div className="vote-member-chips">
         {project.members.map(m=>{
          const v=closeVote.votes?.[m.id]||null;
          return (
           <span key={m.id} className={`vote-chip${v==='completed'?' yes':v==='dissolved'?' no':''}`}>
            {m.username}{m.id===user.id?' (you)':''}: {v==='completed'?'Ready to finish':v==='dissolved'?'Dissolve':'Working'}
           </span>
          );
         })}
        </div>
        {!token&&project.members.filter(m=>m.id!==user.id).length>0&&(
         <div className="demo-vote-sim">
          <small>Demo preview — simulate teammate closure votes:</small>
          <div className="actions">
           {project.members.filter(m=>m.id!==user.id).map(m=>(
            <span key={m.id} className="demo-sim-group">
             <span>{m.username}:</span>
             <button type="button" className="textbtn" onClick={()=>applyDemoCloseVote(m.id,'completed')}>Finish</button>
             <button type="button" className="textbtn" onClick={()=>applyDemoCloseVote(m.id,'dissolved')}>Dissolve</button>
             <button type="button" className="textbtn" onClick={()=>applyDemoCloseVote(m.id,'cancel')}>Clear</button>
            </span>
           ))}
          </div>
         </div>
        )}
       </section>

       {kickProposals.length>0&&(
        <section className="panel kick-banner-panel">
         <div className="sectionhead vote-head">
          <div>
           <h2>Active removal votes (3/5 majority)</h2>
           <p className="tiny-muted">Removing a member requires at least <b>3/5 (60%)</b> of all active members voting yes ({kickThreshold.needed} of {kickThreshold.total} yes). The member named cannot vote on their own removal.</p>
          </div>
          <span className="tag prohibited">{kickProposals.length} active</span>
         </div>
         <div className="kick-proposals-grid">
          {kickProposals.map(kp=>{
           const tally=kp.tally||evaluateKickTally(kp.votes||{},project.members.map(m=>m.id),kp.targetId);
           const isTarget=kp.targetId===user.id;
           const isInitiator=kp.initiatedBy===user.id;
           const myKickVote=Object.prototype.hasOwnProperty.call(kp.votes||{},user.id)?kp.votes[user.id]:null;
           const pctOfNeeded=Math.min(100,Math.round((tally.yes/Math.max(1,tally.needed))*100));
           const busy=kickBusyId===kp.id;
           return (
            <div className="vote-card kick-card" key={kp.id}>
             <div className="vote-card-top">
              <div className="join-person">
               <UserAvatar person={kp.targetProfile} name={kp.targetProfile?.username||'Member'} className="person-avatar vote-avatar"/>
               <span className="member-row-copy">
                <b>Remove {kp.targetProfile?.username||'Member'}{isTarget?' (you)':''}</b>
                <small>Proposed by {kp.initiatorName} · {kp.createdAt?formatChatTime(kp.createdAt):'just now'}</small>
               </span>
              </div>
              {isInitiator&&(
               <button type="button" className="textbtn vote-remove-btn" disabled={busy} onClick={()=>cancelKickVote(kp.id)}>
                {busy?'Cancelling...':'Cancel vote'}
               </button>
              )}
             </div>
             {kp.reason&&<p className="kick-reason">"{kp.reason}"</p>}
             <div className="vote-tally-row">
              <div className="vote-tally-label">
               <span><b>{tally.yes}</b> yes · <b>{tally.no}</b> no ({tally.percent}% of team)</span>
               <span>{tally.voted}/{tally.eligibleVoters} eligible voted · needs <b>{tally.needed}/{tally.total}</b> yes</span>
              </div>
              <div className="coveragebar danger-bar"><i style={{width:`${pctOfNeeded}%`}}/></div>
             </div>
             <div className="vote-member-chips">
              {project.members.map(m=>{
               if(m.id===kp.targetId){
                return <span key={m.id} className="vote-chip muted-chip">{m.username}: Named (no vote)</span>;
               }
               const mv=Object.prototype.hasOwnProperty.call(kp.votes||{},m.id)?kp.votes[m.id]:null;
               return (
                <span key={m.id} className={`vote-chip${mv===true?' no':mv===false?' yes':''}`}>
                 {m.username}{m.id===user.id?' (you)':''}: {mv===true?'Kick':mv===false?'Keep':'Waiting'}
                </span>
               );
              })}
             </div>
             {isTarget?(
              <p className="tiny-muted">You cannot vote on your own removal. You may still leave the project anytime if you prefer.</p>
             ):(
              <div className="actions vote-actions">
               <button
                type="button"
                className={`button small ${myKickVote===true?'vote-btn-no-active':'ghost'}`}
                disabled={busy}
                onClick={()=>voteKick(kp.id,true)}
               >
                {myKickVote===true?'✓ Voted kick':'Vote kick (yes)'}
               </button>
               <button
                type="button"
                className={`button small ${myKickVote===false?'vote-btn-yes-active':'light'}`}
                disabled={busy}
                onClick={()=>voteKick(kp.id,false)}
               >
                {myKickVote===false?'✓ Voted keep':'Vote keep (no)'}
               </button>
              </div>
             )}
             {!token&&project.members.filter(m=>m.id!==user.id&&m.id!==kp.targetId).length>0&&(
              <div className="demo-vote-sim">
               <small>Demo preview — simulate teammate votes:</small>
               <div className="actions">
                {project.members.filter(m=>m.id!==user.id&&m.id!==kp.targetId).map(m=>(
                 <span key={m.id} className="demo-sim-group">
                  <span>{m.username}:</span>
                  <button type="button" className="textbtn" onClick={()=>applyDemoKickVote(kp.id,m.id,true)}>Kick</button>
                  <button type="button" className="textbtn" onClick={()=>applyDemoKickVote(kp.id,m.id,false)}>Keep</button>
                 </span>
                ))}
               </div>
              </div>
             )}
            </div>
           );
          })}
         </div>
        </section>
       )}

       <section className="panel team-profile-panel">
        <div className="sectionhead">
         <div>
          <h2>Combined team role profile</h2>
          <p className="tiny-muted">Automatically combines offered roles, open required roles, optional roles, and prohibited roles from every active team member.</p>
         </div>
         <span className="tag need">Live matchmaking profile</span>
        </div>
        <TeamProfileBreakdown teamProfile={activeTeamProfile}/>
       </section>

       <div className="project-layout">
        <section className="panel">
         <div className="sectionhead">
          <h2>Team members ({totalMembers})</h2>
          <span>{kickThreshold.possible?`Kick vote: ${kickThreshold.needed}/${kickThreshold.total} (3/5)`:'3+ members for kick vote'}</span>
         </div>
         {project.members.map(m=>{
          const hasOpenKick=kickProposals.some(k=>k.targetId===m.id);
          const mPublic=shownPublicRating(m);
          const mNewcomer=isNewcomerProfile(m)||!mPublic;
          return (
           <div className="member-row-wrap" key={m.id}>
            <button type="button" className="member-row" onClick={()=>openProfile(m)}>
             <UserAvatar person={m} className="person-avatar"/>
             <span className="member-row-copy">
              <b className="person-name-row">
               {m.username}{m.id===user.id?' (you)':''}
               {mNewcomer&&<NewcomerBadge/>}
              </b>
              {m.skills?.length>0&&<small>{m.skills.map(s=>s.role).join(' · ')}</small>}
              {m.joinedAt&&<small className="tenure-sub">Joined {formatTenureStamp(m.joinedAt)}</small>}
             </span>
             <span className="ratingbox">
              {mNewcomer?`Newcomer  |  ${m.completedProjects||0} proj`:`★ ${mPublic}  |  ${m.completedProjects||0} proj`}
             </span>
            </button>
            {m.id!==user.id&&(
             hasOpenKick
              ? <span className="tag prohibited member-kick-tag">Vote open</span>
              : <button
                 type="button"
                 className="textbtn member-kick-btn"
                 disabled={!kickThreshold.possible}
                 title={kickThreshold.possible?`Start 3/5 removal vote (${kickThreshold.needed}/${kickThreshold.total} yes needed)`:'Requires at least 3 active members for a 3/5 vote'}
                 onClick={()=>openKickModal(m)}
                >
                 Kick vote
                </button>
            )}
           </div>
          );
         })}

         {formerMembers.length>0&&(
          <div className="former-members-box">
           <h4>Former teammates (chronological)</h4>
           {formerMembers.map(fm=>{
            const ratableInfo=ratableFormerById.get(fm.id);
            const existingScore=(project.myRatings||{})[fm.id];
            return (
             <div className="former-member-row" key={fm.id}>
              <div className="member-row-copy">
               <b>
                {fm.username}{' '}
                <span className={`tag ${fm.leftReason==='kicked'?'prohibited':''}`}>
                 {fm.leftReason==='kicked'?'Removed (3/5)':'Left'}
                </span>
               </b>
               <small>
                {fm.joinedAt?formatTenureStamp(fm.joinedAt):'—'} → {fm.leftAt?formatTenureStamp(fm.leftAt):'—'}
                {ratableInfo?` · ${formatOverlapDuration(ratableInfo.overlapDurationMs)}`:' · Did not overlap with you'}
               </small>
              </div>
              {ratableInfo?(
               <button type="button" className="button ghost small" onClick={()=>openRatingsForProject(project)}>
                {existingScore?`Rated ★${existingScore}`:'Rate'}
               </button>
              ):(
               <span className="tiny-muted">No overlap</span>
              )}
             </div>
            );
           })}
          </div>
         )}

         <div className="idea-box"><b>Project idea</b><p>{project.idea}</p></div>
         <div className="actions">
          <button type="button" className="button light small" onClick={openNominateModal}>+ Propose person to vote</button>
          <button type="button" className="button ghost small" onClick={()=>navigateTo('search')}>Browse Search people</button>
         </div>
        </section>

        <section className="panel">
         <div className="sectionhead vote-head">
          <div>
           <h2>Add people by voting</h2>
           <span className="tiny-muted">Majority rule: needs <b>{neededYes}</b> of <b>{totalMembers}</b> yes</span>
          </div>
          <div className="actions">
           {token&&(
            <button type="button" className="button ghost small" disabled={projectRefreshing} onClick={()=>loadCurrentProject(token,{manual:true})}>
             {projectRefreshing?'Refreshing...':'Refresh'}
            </button>
           )}
           <button type="button" className="button small" onClick={openNominateModal}>+ Propose</button>
          </div>
         </div>
         {(project.joinRequests||[]).length
          ? project.joinRequests.map(j=>{
             const rawVotes=project.votes?.[j.id]||{};
             const activeVotes=Object.entries(rawVotes).filter(([vid])=>activeMemberIds.has(vid));
             const yesCount=activeVotes.filter(([,v])=>v).length;
             const noCount=activeVotes.filter(([,v])=>!v).length;
             const myVote=Object.prototype.hasOwnProperty.call(rawVotes,user.id)?rawVotes[user.id]:null;
             const pct=Math.min(100,Math.round((yesCount/Math.max(1,neededYes))*100));
             const candMatch=j.teamFit||(activeTeamProfile?evaluateTeamMatch(j.person,activeTeamProfile):null);
             const candMatchedRoles=j.teamFit?.matchedRoles||[...(candMatch?.matchedTeamRequired||[]),...(candMatch?.matchedTeamOptional||[])].map(x=>x.role);
             const candPublicRating=shownPublicRating(j.person);
             const candNewcomer=isNewcomerProfile(j.person)||!candPublicRating;
             const busy=voteBusyId===j.id||removingReqId===j.id;
             return (
              <div className="join-candidate vote-card" key={j.id}>
               <div className="vote-card-top">
                <button type="button" className="join-person" onClick={()=>openProfile(j.person)}>
                 <UserAvatar person={j.person} className="person-avatar vote-avatar"/>
                 <span className="member-row-copy">
                  <b className="person-name-row">{j.person.username} {candNewcomer&&<NewcomerBadge/>}</b>
                  <small>{candNewcomer?'Newcomer':`★ ${candPublicRating}`}  |  {j.person.completedProjects||0} projects</small>
                 </span>
                </button>
                <button
                 type="button"
                 className="textbtn vote-remove-btn"
                 disabled={busy}
                 onClick={()=>removeJoinRequest(j)}
                >
                 {removingReqId===j.id?'Removing...':'Remove'}
                </button>
               </div>

               {candMatch?.eligible&&(
                <div className="vote-fit-strip">
                 <span className={`match-type-badge ${j.origin==='proposal'?'opt':'req'}`}>
                  {j.origin==='proposal'?'Team proposal · sends invite':'Join request · joins on Yes'}
                 </span>
                 <span className={`match-type-badge ${candMatch.fillsRequired?'req':'opt'}`}>
                  {candMatch.fillsRequired?'Fills required role':'Fills optional role'}
                 </span>
                 <small>
                  {candMatchedRoles.slice(0,3).join(', ')}
                 </small>
                </div>
               )}
               {!candMatch?.eligible&&(
                <div className="vote-fit-strip">
                 <span className={`match-type-badge ${j.origin==='proposal'?'opt':'req'}`}>
                  {j.origin==='proposal'?'Team proposal · sends invite':'Join request · joins on Yes'}
                 </span>
                </div>
               )}

               {j.person.skills?.length>0&&(
                <div className="tags vote-tags">
                 {j.person.skills.slice(0,4).map(s=>(
                  <span className="tag role-star-tag" key={s.role}>{s.role}</span>
                 ))}
                </div>
               )}

               <div className="vote-tally-row">
                <div className="vote-tally-label">
                 <span><b>{yesCount}</b> yes · <b>{noCount}</b> no</span>
                 <span>{activeVotes.length}/{totalMembers} voted · needs {neededYes} yes</span>
                </div>
                <div className="coveragebar"><i style={{width:`${pct}%`}}/></div>
               </div>

               <div className="vote-member-chips">
                {project.members.map(m=>{
                 const mv=Object.prototype.hasOwnProperty.call(rawVotes,m.id)?rawVotes[m.id]:null;
                 return (
                  <span key={m.id} className={`vote-chip${mv===true?' yes':mv===false?' no':''}`}>
                   {m.username}{m.id===user.id?' (you)':''}: {mv===true?'Yes':mv===false?'No':'Waiting'}
                  </span>
                 );
                })}
               </div>

               <div className="actions vote-actions">
                <button
                 type="button"
                 className={`button small ${myVote===true?'vote-btn-yes-active':'light'}`}
                 disabled={busy}
                 onClick={()=>voteFor(j.id,true)}
                >
                 {myVote===true?'✓ Voted yes':'Vote yes'}
                </button>
                <button
                 type="button"
                 className={`button small ${myVote===false?'vote-btn-no-active':'ghost'}`}
                 disabled={busy}
                 onClick={()=>voteFor(j.id,false)}
                >
                 {myVote===false?'✕ Voted no':'Vote no'}
                </button>
               </div>

               {!token&&project.members.filter(m=>m.id!==user.id).length>0&&(
                <div className="demo-vote-sim">
                 <small>Demo preview — simulate teammate votes:</small>
                 <div className="actions">
                  {project.members.filter(m=>m.id!==user.id).map(m=>(
                   <span key={m.id} className="demo-sim-group">
                    <span>{m.username}:</span>
                    <button type="button" className="textbtn" onClick={()=>applyDemoVote(j.id,m.id,true)}>Yes</button>
                    <button type="button" className="textbtn" onClick={()=>applyDemoVote(j.id,m.id,false)}>No</button>
                   </span>
                  ))}
                 </div>
                </div>
               )}
              </div>
             );
            })
          : (
           <div className="empty compact-empty">
            <b>No active votes right now.</b>
            <p className="tiny-muted">Click <b>+ Propose</b> to nominate an available person, or wait for incoming team join requests.</p>
           </div>
          )}
         {!token&&<button type="button" className="button ghost small" onClick={addDemoJoinRequest}>Add a sample join request</button>}
         <p className="muted tiny">Once <b>{neededYes}</b> {neededYes===1?'member votes':'members vote'} yes, join requests add the person directly while team proposals send them a team invitation. If everyone votes without a majority, the vote closes.</p>
        </section>
       </div>

       <section className="panel inline-chat-panel">
        {(()=>{
         const projMeta=roomE2eeMeta[`project:${project.id}`]||null;
         const needsUnlock=Boolean(token&&e2eeStatus==='needs_unlock');
         return (
          <>
           <div className="chat-head">
            <div>
             <div className="chat-head-title">
              <h2>Active project chat</h2>
              <span className={`e2ee-pill${needsUnlock?' locked':projMeta?.missingPublicKeyNames?.length?' warn':''}`} title={e2eeFingerprint?`Key fingerprint: ${e2eeFingerprint}`:'ECDH P-256 + AES-256-GCM'}>
               {needsUnlock?'🔑 Key locked':projMeta?.keyVersion?`🔒 End-to-end encrypted · v${projMeta.keyVersion}`:'🔒 End-to-end encrypted'}
              </span>
             </div>
             <small>{project.members.map(m=>m.username).join(', ')}  ·  {totalMembers} {totalMembers===1?'member':'members'}</small>
            </div>
            <div className="actions">
             {token&&(
              <button type="button" className="button ghost small" disabled={chatLoading} onClick={()=>loadProjectMessages(project.id,token,false)}>
               {chatLoading?'Loading...':'Refresh'}
              </button>
             )}
             <button type="button" className="button light small" onClick={openProjectChat}>Full view</button>
            </div>
           </div>
           {needsUnlock&&(
            <div className="chat-unlock-banner">
             <div><b>Unlock your encryption key</b> to decrypt and send messages in this browser session.</div>
             <form className="chat-unlock-form" onSubmit={unlockWithPassphrase}>
              <input
               type="password"
               value={e2eeUnlockPassword}
               onChange={e=>setE2eeUnlockPassword(e.target.value)}
               placeholder="Enter account password..."
               disabled={e2eeUnlockBusy}
              />
              <button type="submit" className="button small" disabled={e2eeUnlockBusy||!e2eeUnlockPassword}>
               {e2eeUnlockBusy?'Unlocking...':'Unlock'}
              </button>
              <button type="button" className="button ghost small" disabled={e2eeUnlockBusy||!e2eeUnlockPassword} onClick={resetChatKeyWithPassphrase}>
               New key
              </button>
             </form>
             {e2eeUnlockError&&<div className="tiny-muted danger-text">{e2eeUnlockError}</div>}
            </div>
           )}
           {token&&!needsUnlock&&projMeta?.missingPublicKeyNames?.length>0&&(
            <div className="chat-unlock-banner">
             <span>Waiting for {projMeta.missingPublicKeyNames.join(', ')} to sign in once so their encryption key is ready for new messages.</span>
            </div>
           )}
           {chatError&&<div className="chat-error-bar">{chatError}</div>}
           <div className="chat-log inline-chat-log" ref={inlineChatLogRef}>
            {chatLoading&&!activeProjectMessages.length?(
             <div className="chat-empty-state">Loading encrypted messages...</div>
            ):activeProjectMessages.length?(
             activeProjectMessages.map(m=>{
              if(m.kind==='system'){
               return (
                <div className="chat-system-pill" key={m.id}>
                 <span>{m.body}</span>
                 {m.createdAt&&<time>{formatChatTime(m.createdAt)}</time>}
                </div>
               );
              }
              const isMine=(m.senderId&&m.senderId===user.id)||m.senderName===user.username;
              const senderAvatar=m.senderAvatarUrl||m.avatar_url||project.members.find(mb=>mb.id===m.senderId||mb.username===m.senderName)?.avatar_url||null;
              return (
               <div className={isMine?'chat-row mine':'chat-row'} key={m.id}>
                {!isMine&&<UserAvatar name={m.senderName||'M'} avatarUrl={senderAvatar} className="chat-avatar"/>}
                <div className={isMine?'bubble mine':'bubble'}>
                 <div className="bubble-meta">
                  <b>{isMine?'You':m.senderName}</b>
                  {m.createdAt&&<time>{formatChatTime(m.createdAt)}</time>}
                 </div>
                 <p>{m.body}</p>
                </div>
               </div>
              );
             })
            ):(
             <div className="chat-empty-state">
              <b>Start the encrypted conversation</b>
              <span>Say hello to your teammates. Only current project members hold the decryption key.</span>
             </div>
            )}
           </div>
           <form className="chat-send" onSubmit={e=>{e.preventDefault();sendProjectMessage(message);}}>
            <input
             value={message}
             maxLength={2000}
             disabled={chatSending||needsUnlock}
             onChange={e=>setMessage(e.target.value)}
             placeholder={needsUnlock?'Unlock your key above to message...':`Message ${project.name}...`}
            />
            <button type="submit" className="button" disabled={chatSending||needsUnlock||!message.trim()}>
             {chatSending?'Encrypting...':'Send'}
            </button>
           </form>
           <div className="chat-safety">
            {token
             ? (chatPersisted===false
                ? 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Run the latest supabase/schema.sql to persist ciphertext history across server restarts.'
                : 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Only active teammates hold the room key, and the key rotates whenever a member leaves.')
             : 'Demo mode: messages are encrypted in-browser with Web Crypto AES-256-GCM.'}
           </div>
          </>
         );
        })()}
       </section>
      </>
     );
    })():<div className="empty"><b>No active team yet.</b><p className="muted">Accept an invitation to form a team, or request to join one in Team suggestions.</p><button type="button" className="button light small" onClick={()=>navigateTo('teams')}>Browse Team suggestions</button></div>)}

    {view==='messages'&&(()=>{
     const isProjectThread=Boolean(activeThread?.kind==='project'&&activeThread?.projectId);
     const threadProject=isProjectThread
      ? (projects.find(p=>p.id===activeThread.projectId)||(project?.id===activeThread.projectId?project:{id:activeThread.projectId,name:activeThread.name,idea:activeThread.idea,status:activeThread.projectStatus||'completed',members:activeThread.members||[],allMembers:activeThread.members||[]}))
      : null;
     const isActiveProjectThread=Boolean(isProjectThread&&(threadProject?.status==='active'||project?.id===activeThread?.projectId));
     const isDirectThread=Boolean(activeThread?.kind==='direct'&&activeThread?.conversationId);
     const isInviteChatThread=Boolean(activeThread?.kind==='chat-only'&&activeThread?.inviteId);
     const directPartner=isDirectThread?(activeThread?.members?.find(m=>m.id!==user?.id)||null):null;
     const invitePartner=isInviteChatThread?(activeThread?.members?.find(m=>m.id!==user?.id)||null):null;
     const otherPartner=directPartner||invitePartner;
     const linkedInvite=isInviteChatThread?inbox.find(i=>i.id===activeThread.inviteId):null;
     const shownMessages=isProjectThread
      ? activeThreadProjectMessages
      : isDirectThread
       ? activeDirectThreadMessages
       : isInviteChatThread
        ? activeInviteThreadMessages
        : (activeThread?.messages||[]).map((m,i)=>({
           id:m.id||`local-${i}`,
           senderId:m.senderId||null,
           senderName:m.senderName||m.from||'Member',
           body:m.body??m.text??'',
           kind:m.kind||(m.from==='ProjectCrew'?'system':'message'),
           createdAt:m.createdAt||null
          }));
     const roomCacheKey=isProjectThread
      ? `project:${activeThread.projectId}`
      : isDirectThread
       ? `direct:${activeThread.conversationId}`
       : isInviteChatThread
        ? `invite:${activeThread.inviteId}`
        : '';
     const roomMeta=roomCacheKey?(roomE2eeMeta[roomCacheKey]||null):null;
     const needsUnlock=Boolean(token&&e2eeStatus==='needs_unlock'&&(isProjectThread||isDirectThread||isInviteChatThread));
     const canAcceptLinkedInvite=Boolean(
      linkedInvite&&
      linkedInvite.recipientId===user?.id&&
      (linkedInvite.status==='pending'||linkedInvite.status==='chat_only')
     );
     const isInviteClosed=Boolean(linkedInvite&&(linkedInvite.status==='passed'||linkedInvite.status==='accepted'||linkedInvite.status==='expired'));
     const threadMembers=isProjectThread
      ? (threadProject?.members?.length?threadProject.members:(activeThread?.members||[]))
      : (activeThread?.members||[]);
     return (
      <>
       <div className="welcome">
        <div>
         <div className="eyebrow">Encrypted Messages</div>
         <h1>Conversations.</h1>
         <p>End-to-end encrypted active &amp; past project rooms, 1-on-1 teammate chats, and "Chat first" invitation threads.</p>
        </div>
        <div className="actions">
         <button type="button" className="button ghost small" onClick={()=>navigateTo('invites')}>Invitations</button>
         <button type="button" className="button ghost small" onClick={()=>navigateTo('projects')}>Your projects</button>
         {project&&(
          <button type="button" className="button light small" onClick={()=>navigateTo('project')}>Back to My project</button>
         )}
        </div>
       </div>
       {threads.length?(
        <div className="chat-layout">
         <aside className="panel thread-list">
          {threads.map(t=>{
           const isProj=t.kind==='project';
           const isDir=t.kind==='direct';
           const tp=isProj?projects.find(p=>p.id===t.projectId):null;
           const projStatus=tp?.status||t.projectStatus||(t.projectId===project?.id?'active':'completed');
           const title=isProj
            ? (tp?.name||t.name||project?.name||'Project chat')
            : (t.members.find(m=>m.id!==user.id)?.username||'Direct chat');
           const subLabel=isProj
            ? (projStatus==='active'
               ? `🔒 Active project · ${(t.members||[]).length} members`
               : `🔒 ${projStatus==='completed'?'Completed':'Dissolved'} project`)
            : isDir
             ? '🔒 Past teammate · Direct'
             : '🔒 Chat first';
           return (
            <button
             type="button"
             className={activeThread?.id===t.id?'thread active-thread':'thread'}
             key={t.id}
             onClick={()=>{
              setSelectedThread(t.id);
              if(isProj&&token&&t.projectId)loadProjectMessages(t.projectId,token,false);
              if(isDir&&token&&t.conversationId)loadDirectMessages(t.conversationId,token,false);
              if(!isProj&&!isDir&&token&&t.inviteId)loadInviteMessages(t.inviteId,token,false);
             }}
            >
             <span className="thread-title">{title}</span>
             <small>{subLabel}</small>
            </button>
           );
          })}
         </aside>
         <section className="panel chat-panel">
          <div className="chat-head">
           <div>
            <div className="chat-head-title">
             <b>
              {isProjectThread
               ? (threadProject?.name||activeThread?.name||'Project chat')
               : (activeThread?.members.filter(m=>m.id!==user.id).map(m=>m.username).join(', ')||'Conversation')}
             </b>
             <span className={`e2ee-pill${needsUnlock?' locked':roomMeta?.missingPublicKeyNames?.length?' warn':''}`} title={e2eeFingerprint?`Key fingerprint: ${e2eeFingerprint}`:'ECDH P-256 + AES-256-GCM'}>
              {needsUnlock?'🔑 Key locked':roomMeta?.keyVersion?`🔒 End-to-end encrypted · v${roomMeta.keyVersion}`:'🔒 End-to-end encrypted'}
             </span>
            </div>
            <small>
             {isProjectThread
              ? `${isActiveProjectThread?'Active team':(threadProject?.status==='completed'?'Completed project':'Dissolved project')}: ${threadMembers.map(m=>m.username).join(', ')}`
              : isDirectThread
               ? (activeThread?.sharedProjects?.length
                  ? `Worked together on ${activeThread.sharedProjects.map(sp=>sp.name).join(', ')}`
                  : 'Past teammate direct chat')
               : 'Chat first · no active project formed yet'}
            </small>
           </div>
           <div className="actions">
            {isProjectThread&&!isActiveProjectThread&&!project&&threadProject&&(
             <button type="button" className="button light small" onClick={()=>openContinueModal({project:threadProject})}>
              Continue group
             </button>
            )}
            {isDirectThread&&directPartner&&!project&&(
             <button type="button" className="button light small" onClick={()=>openContinueModal({person:directPartner})}>
              Continue together
             </button>
            )}
            {(isDirectThread||isInviteChatThread)&&otherPartner&&(
             <button type="button" className="button danger-ghost small" onClick={()=>openBlockConfirm(otherPartner)}>
              Block user
             </button>
            )}
            {token&&(isProjectThread||isDirectThread||isInviteChatThread)&&(
             <button
              type="button"
              className="button ghost small"
              disabled={chatLoading}
              onClick={()=>{
               if(isProjectThread)loadProjectMessages(activeThread.projectId,token,false);
               else if(isDirectThread)loadDirectMessages(activeThread.conversationId,token,false);
               else if(isInviteChatThread)loadInviteMessages(activeThread.inviteId,token,false);
              }}
             >
              {chatLoading?'Loading...':'Refresh'}
             </button>
            )}
           </div>
          </div>
          {isInviteChatThread&&(linkedInvite?.idea||activeThread?.idea)&&(
           <div className="chat-invite-pitch">
            <div>
             <div className="eyebrow">Invite pitch</div>
             <p>{linkedInvite?.idea||activeThread.idea}</p>
            </div>
            {canAcceptLinkedInvite&&(
             <div className="actions">
              <button
               type="button"
               className="button light small"
               disabled={respondingId===linkedInvite.id}
               onClick={()=>respond(linkedInvite,'pass')}
              >
               {respondingId===linkedInvite.id?'Saving...':'Pass'}
              </button>
              <button
               type="button"
               className="button small"
               disabled={respondingId===linkedInvite.id}
               onClick={()=>respond(linkedInvite,'accept')}
              >
               {respondingId===linkedInvite.id?'Working...':(linkedInvite.projectId?(linkedInvite.approvedProposal?'Accept & join team':'Request to join'):'Accept & start')}
              </button>
             </div>
            )}
           </div>
          )}
          {needsUnlock&&(
           <div className="chat-unlock-banner">
            <div><b>Unlock your encryption key</b> to read or send encrypted messages in this browser session.</div>
            <form className="chat-unlock-form" onSubmit={unlockWithPassphrase}>
             <input
              type="password"
              value={e2eeUnlockPassword}
              onChange={e=>setE2eeUnlockPassword(e.target.value)}
              placeholder="Enter account password..."
              disabled={e2eeUnlockBusy}
             />
             <button type="submit" className="button small" disabled={e2eeUnlockBusy||!e2eeUnlockPassword}>
              {e2eeUnlockBusy?'Unlocking...':'Unlock'}
             </button>
             <button type="button" className="button ghost small" disabled={e2eeUnlockBusy||!e2eeUnlockPassword} onClick={resetChatKeyWithPassphrase}>
              New key
             </button>
            </form>
            {e2eeUnlockError&&<div className="tiny-muted danger-text">{e2eeUnlockError}</div>}
           </div>
          )}
          {token&&!needsUnlock&&roomMeta?.missingPublicKeyNames?.length>0&&(
           <div className="chat-unlock-banner">
            <span>Waiting for {roomMeta.missingPublicKeyNames.join(', ')} to sign in once so their encryption key is registered.</span>
           </div>
          )}
          {(isProjectThread||isDirectThread||isInviteChatThread)&&chatError&&<div className="chat-error-bar">{chatError}</div>}
          <div className="chat-log" ref={chatLogRef}>
           {(isProjectThread||isDirectThread||isInviteChatThread)&&chatLoading&&!shownMessages.length?(
            <div className="chat-empty-state">Loading encrypted messages...</div>
           ):shownMessages.length?(
            shownMessages.map(m=>{
             if(m.kind==='system'){
              return (
               <div className="chat-system-pill" key={m.id}>
                <span>{m.body}</span>
                {m.createdAt&&<time>{formatChatTime(m.createdAt)}</time>}
               </div>
              );
             }
             const isMine=(m.senderId&&m.senderId===user.id)||m.senderName===user.username;
             const senderAvatar=m.senderAvatarUrl||m.avatar_url||(activeThread?.members||[]).find(mb=>mb.id===m.senderId||mb.username===m.senderName)?.avatar_url||project?.members?.find(mb=>mb.id===m.senderId||mb.username===m.senderName)?.avatar_url||null;
             return (
              <div className={isMine?'chat-row mine':'chat-row'} key={m.id}>
               {!isMine&&<UserAvatar name={m.senderName||'M'} avatarUrl={senderAvatar} className="chat-avatar"/>}
               <div className={isMine?'bubble mine':'bubble'}>
                <div className="bubble-meta">
                 <b>{isMine?'You':m.senderName}</b>
                 {m.createdAt&&<time>{formatChatTime(m.createdAt)}</time>}
                </div>
                <p>{m.body}</p>
               </div>
              </div>
             );
            })
           ):(
            <div className="chat-empty-state">
             <b>No messages yet</b>
             <span>
              {isInviteChatThread
               ? 'Start an end-to-end encrypted chat to discuss scope before forming a team.'
               : isDirectThread
                ? 'Continue chatting with your former teammate about new ideas or next steps.'
                : 'Write the first encrypted message below to get the conversation going.'}
             </span>
            </div>
           )}
          </div>
          <form className="chat-send" onSubmit={e=>{e.preventDefault();sendMessage();}}>
           <input
            value={message}
            maxLength={2000}
            disabled={chatSending||needsUnlock||isInviteClosed}
            onChange={e=>setMessage(e.target.value)}
            placeholder={
             isInviteClosed
              ? 'This invitation is closed.'
              : needsUnlock
               ? 'Unlock your encryption key above first...'
               : isDirectThread&&directPartner
                ? `Message ${directPartner.username}...`
                : 'Write an encrypted message...'
            }
           />
           <button type="submit" className="button" disabled={chatSending||needsUnlock||isInviteClosed||!message.trim()}>
            {chatSending?'Encrypting...':'Send'}
           </button>
          </form>
          <div className="chat-safety">
           {token
            ? (isProjectThread
               ? (chatPersisted===false
                  ? 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Run the latest supabase/schema.sql to persist history across restarts.'
                  : isActiveProjectThread
                   ? 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Only active project members hold the room key.'
                   : 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Past team chat stays open so you can catch up or start a next project.')
               : isDirectThread
                ? (directChatPersisted===false
                   ? 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Run the latest supabase/schema.sql to persist direct chats across restarts.'
                   : 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Private 1-on-1 room for past teammates.')
                : (inviteChatPersisted===false
                   ? 'End-to-end encrypted (ECDH P-256 + AES-256-GCM) between sender and recipient. Run the latest supabase/schema.sql to save across restarts.'
                   : 'End-to-end encrypted (ECDH P-256 + AES-256-GCM). Only you and the other invite participant can read these messages.'))
            : 'Demo mode: messages are encrypted locally in your browser with Web Crypto AES-256-GCM.'}
          </div>
         </section>
        </div>
       ):(
        <div className="empty">
         <b>No conversations yet.</b>
         <p className="muted">Accept an invitation to open your active project chat, choose "Chat first" on an invitation, or message a past teammate from Your projects.</p>
         <button type="button" className="button light small" onClick={()=>navigateTo('invites')}>Open Invitations</button>
        </div>
       )}
      </>
     );
    })()}

    {view==='projects'&&(
     <>
      <div className="welcome">
       <div>
        <div className="eyebrow">History</div>
        <h1>Your projects.</h1>
        <p>Chronological timeline of your teams. Keep chatting with past groups, message former teammates, or continue building together.</p>
       </div>
       {token&&(
        <div className="actions">
         <button type="button" className="button ghost small" disabled={historyLoading||pastTeammatesLoading} onClick={()=>{loadProjectHistory(token);loadPastTeammates(token);}}>
          {historyLoading||pastTeammatesLoading?'Refreshing...':'Refresh'}
         </button>
        </div>
       )}
      </div>
      {projects.length?(
       <div className="people-grid">
        {projects.map(p=>{
         const leftEarly=Boolean(p.myMembership?.leftAt||(p.leftMemberIds||[]).includes(user.id));
         const wasKicked=p.myMembership?.leftReason==='kicked'||p.leftReason==='kicked';
         const statusLabel=p.status==='active'
          ? (wasKicked?'Removed (3/5 vote) · Team active':leftEarly?'Left early · Team active':'Active')
          : (p.status==='completed'?'Completed':'Dissolved')+(wasKicked?' · Removed early':leftEarly?' · Left early':'');
         const cls=token
          ? {ratable:p.ratableMembers||[],nonOverlapping:p.nonOverlappingMembers||[]}
          : computeDemoRatingClassification(p);
         const pendingCount=cls.ratable.filter(t=>!(p.myRatings||{})[t.id]).length;
         const roster=p.allMembers?.length?p.allMembers:(p.members||[]);
         const canContinue=p.status!=='active'&&!wasKicked&&!project;
         return (
          <article className="panel history-card" key={p.id}>
           <div className="history-card-head">
            <div className="eyebrow">{statusLabel}</div>
            {pendingCount>0&&<span className="tag need">{pendingCount} to rate</span>}
           </div>
           <h3>{p.name}</h3>
           <p>{p.idea}</p>
           {(p.created_at||p.completed_at||p.myMembership?.leftAt)&&(
            <div className="tiny-muted history-dates">
             Started {formatTenureStamp(p.created_at||(p.createdAt?new Date(p.createdAt).toISOString():null))}
             {p.myMembership?.leftAt?` · You ${wasKicked?'removed':'left'} ${formatTenureStamp(p.myMembership.leftAt)}`:''}
             {p.completed_at?` · Closed ${formatTenureStamp(p.completed_at)}`:''}
            </div>
           )}
           <div className="tags">
            {roster.map(m=>(
             <i className={`tag${m.leftReason==='kicked'?' prohibited':''}`} key={m.id}>
              {m.username}{m.leftReason==='kicked'?' (removed)':m.leftAt?' (left)':''}
             </i>
            ))}
           </div>
           {cls.nonOverlapping.length>0&&(
            <p className="tiny-muted">{cls.nonOverlapping.length} {cls.nonOverlapping.length===1?'member didn’t':'members didn’t'} overlap with your tenure.</p>
           )}
           <div className="actions">
            {p.status==='active'&&!leftEarly&&(
             <button type="button" className="button small" onClick={()=>navigateTo('project')}>Open workspace</button>
            )}
            {p.status!=='active'&&!wasKicked&&(
             <button type="button" className="button ghost small" onClick={()=>openPastProjectChat(p)}>Team chat</button>
            )}
            {canContinue&&(
             <button type="button" className="button light small" onClick={()=>openContinueModal({project:p})}>Continue with this group</button>
            )}
            {cls.ratable.length>0&&(
             <button type="button" className={`button ${pendingCount>0?'light':'ghost'} small`} onClick={()=>openRatingsForProject(p)}>
              {pendingCount>0?`Rate teammates (${pendingCount})`:'Update ratings'}
             </button>
            )}
           </div>
          </article>
         );
        })}
       </div>
      ):<div className="empty"><b>No project history yet.</b>Others see you as a <b>Newcomer</b> until you receive ratings from {MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} projects. Your private matching rating is ★ {shownRating(user)}.</div>}

      <section className="past-teammates-section">
       <div className="sectionhead">
        <div>
         <div className="eyebrow">Past teammates</div>
         <h2>People you've worked with</h2>
         <p className="tiny-muted">Keep messaging people from your previous projects or team up again on something new.</p>
        </div>
        {project&&<span className="tag">Finish or leave active team to start a new one</span>}
       </div>
       {pastTeammatesLoading&&!displayedPastTeammates.length?(
        <div className="empty compact-empty">Loading past teammates...</div>
       ):displayedPastTeammates.length?(
        <div className="people-grid">
         {displayedPastTeammates.map(tm=>{
          const tmPublic=shownPublicRating(tm);
          const tmNewcomer=isNewcomerProfile(tm)||!tmPublic;
          return (
           <article className="panel teammate-card" key={tm.id}>
            <div className="personhead">
             <button type="button" className="personid" onClick={()=>openProfile(tm)}>
              <UserAvatar person={tm} className="avatar"/>
              <div>
               <b className="person-name-row">{tm.username} {tmNewcomer&&<NewcomerBadge/>}</b>
               <span>
                {tmNewcomer?'Newcomer':`★ ${tmPublic}`} · {tm.completedProjects||0} proj
               </span>
              </div>
             </button>
             {tm.busyOnProject&&<span className="tag">In another team</span>}
            </div>
            {tm.skills?.length>0&&(
             <div className="tags">
              {tm.skills.slice(0,4).map(s=><i className="tag role-star-tag" key={s.role}>{s.role}</i>)}
             </div>
            )}
            {tm.sharedProjects?.length>0&&(
             <div className="tiny-muted">
              Worked together on: {tm.sharedProjects.map(sp=>sp.name).join(', ')}
             </div>
            )}
            <div className="actions">
             <button type="button" className="button ghost small" onClick={()=>openProfile(tm)}>Profile</button>
             <button type="button" className="button light small" onClick={()=>openDirectChatWithPerson(tm)}>Chat</button>
             <button
              type="button"
              className="button small"
              disabled={Boolean(project||tm.busyOnProject)}
              title={project?'Leave or finish your active project first':tm.busyOnProject?`${tm.username} is currently in another active project`:'Start a new project together'}
              onClick={()=>openContinueModal({person:tm})}
             >
              Continue together
             </button>
            </div>
           </article>
          );
         })}
        </div>
       ):(
        <div className="empty compact-empty">
         <b>No past teammates yet.</b>
         <p className="tiny-muted">Teammates you work with on projects will appear here so you can chat or team up again anytime.</p>
        </div>
       )}
      </section>
     </>
    )}

    {view==='profile'&&(
     <>
      <div className="welcome">
       <div className="profile-hero-head">
        <UserAvatar person={user} className="avatar profile-hero-avatar"/>
        <div>
         <div className="eyebrow">Your profile</div>
         <h1 className="person-name-row">{user.username} {isNewcomerProfile(user)&&<NewcomerBadge title={`Visible to others until you receive ratings from ${MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} projects`}/>}</h1>
         <p>
          {isNewcomerProfile(user)
           ? <>Shown publicly as <b>Newcomer</b> ({getRatedProjectsCount(user)}/{MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} rated projects)  |  Private matching rating: ★ {shownRating(user)}  |  {user.completedProjects} completed projects</>
           : <>Public rating: ★ {shownRating(user)} (Teammate avg across {getRatedProjectsCount(user)} rated projects)  |  {user.completedProjects} completed projects</>}
         </p>
         {token&&user.email&&<p className="private-email">Private email: <b>{user.email}</b></p>}
        </div>
       </div>
       <button className="button" onClick={()=>openProfileEditor(user)}>Edit profile</button>
      </div>
      <AvatarSettingsCard
       user={user}
       token={token}
       demoCandidates={demoAvatarViewerPool}
       onUpdated={applyAvatarUpdate}
       notify={notify}
      />
      <section className="panel profile-view"><ProfileDetails person={user} isSelf/></section>

      <section className="panel blocked-panel">
       <div className="sectionhead">
        <div>
         <h2>Blocked users ({blockedUsers.length})</h2>
         <p className="tiny-muted">Blocked people cannot send you invitations, join your votes, message you directly, or appear in your search and team suggestions.</p>
        </div>
       </div>
       {blockedUsers.length?(
        <div className="blocked-list">
         {blockedUsers.map(b=>(
          <div className="blocked-row" key={b.id}>
           <div className="blocked-row-id">
            <span className="person-avatar">{(b.username||'U').slice(0,2).toUpperCase()}</span>
            <div>
             <b>{b.username}</b>
             {b.blockedAt&&<small className="tiny-muted"> · Blocked {formatTenureStamp(b.blockedAt)}</small>}
            </div>
           </div>
           <button
            type="button"
            className="button ghost small"
            disabled={blockBusyId===b.id}
            onClick={()=>unblockUser(b.id,b.username)}
           >
            {blockBusyId===b.id?'Unblocking...':'Unblock'}
           </button>
          </div>
         ))}
        </div>
       ):(
        <p className="tiny-muted">You haven’t blocked anyone. You can block someone from their profile or direct chat.</p>
       )}
      </section>
     </>
    )}
   </main>

   {modal==='person'&&selected&&(()=>{
    const viewingSelf=selected.id===user?.id;
    const selPublic=shownPublicRating(selected);
    const selNewcomer=isNewcomerProfile(selected)||!selPublic;
    const isBlockedTarget=blockedIdSet.has(selected.id);
    const isPastTeammate=displayedPastTeammates.some(t=>t.id===selected.id);
    return (
     <Modal onClose={()=>setModal('')}>
      <div className="profileModalHead">
       <UserAvatar person={viewingSelf?user:selected} className="avatar"/>
       <div>
        <h2 className="person-name-row">{selected.username} {selNewcomer&&<NewcomerBadge/>}</h2>
        <p>
         {selNewcomer
          ? `Newcomer · Rating shown after ${MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} rated projects  |  ${selected.completedProjects||0} completed projects`
          : `Rating: ★ ${selPublic} (Teammate avg)  |  ${selected.completedProjects||0} completed projects`}
        </p>
       </div>
      </div>
      <ProfileDetails person={viewingSelf?user:selected} isSelf={viewingSelf}/>
      <div className="profileFacts">
       {selNewcomer
        ? <div><strong>Newcomer</strong><span>{viewingSelf?`Private avg ★ ${shownRating(user)} (${getRatedProjectsCount(user)}/${MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} rated)`:`Rated after ${MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} projects`}</span></div>
        : <div><strong>★ {selPublic}</strong><span>Teammate avg</span></div>}
       <div><strong>{selected.completedProjects||0}</strong><span>Projects completed</span></div>
      </div>
      <div className="modalfoot">
       <button type="button" className="button ghost" onClick={()=>setModal('')}>Close</button>
       {!viewingSelf&&!isBlockedTarget&&isPastTeammate&&(
        <button type="button" className="button light" onClick={()=>openDirectChatWithPerson(selected)}>Direct chat</button>
       )}
       {!viewingSelf&&!isBlockedTarget&&isPastTeammate&&!project&&(
        <button type="button" className="button light" onClick={()=>openContinueModal({person:selected})}>Continue together</button>
       )}
       {!viewingSelf&&!isBlockedTarget&&project&&!project.members.some(m=>m.id===selected.id)&&(
        (project.joinRequests||[]).some(j=>j.person?.id===selected.id)
         ? <button type="button" className="button light" onClick={()=>{setModal('');navigateTo('project');}}>View in vote queue</button>
         : <button type="button" className="button light" disabled={nominateBusyId===selected.id} onClick={async()=>{await nominatePerson(selected);setModal('');}}>
            {nominateBusyId===selected.id?'Proposing...':'Propose for vote'}
           </button>
       )}
       {!viewingSelf&&!isBlockedTarget&&(!project||!project.members.some(m=>m.id===selected.id))&&(
        getInviteStateForPerson(selected.id)==='sent'
         ? <button type="button" className="button invite-sent-btn" onClick={()=>{setModal('');openInvites('sent');}}>View sent invite</button>
         : getInviteStateForPerson(selected.id)==='received'
          ? <button type="button" className="button light" onClick={()=>{setModal('');openInvites('received');}}>Respond to invite</button>
          : <button type="button" className="button" onClick={()=>invitePerson(selected)}>{project?'Invite to team':'Invite to project'}</button>
       )}
      </div>
      {!viewingSelf&&(
       <div className="actions" style={{justifyContent:'space-between',marginTop:10}}>
        {isBlockedTarget?(
         <button type="button" className="textbtn" disabled={blockBusyId===selected.id} onClick={()=>unblockUser(selected.id,selected.username)}>
          {blockBusyId===selected.id?'Unblocking...':'Unblock user'}
         </button>
        ):(
         <button type="button" className="textbtn danger-link" onClick={()=>openBlockConfirm(selected)}>
          Block user
         </button>
        )}
        <button type="button" className="textbtn report" onClick={showReport}>Report profile</button>
       </div>
      )}
     </Modal>
    );
   })()}

   {modal==='invite'&&selected&&(
    <Modal onClose={()=>setModal('')}>
     <h2>{project?`Invite ${selected.username} to ${project.name}`:`Invite ${selected.username}`}</h2>
     <p className="muted">Share your project idea and what you'd love to build together. They can accept, chat first, or pass.</p>
     <div className="invite-target-card">
      <UserAvatar person={selected} className="person-avatar"/>
      <div className="invite-target-copy">
       <b className="person-name-row">{selected.username} {(isNewcomerProfile(selected)||!shownPublicRating(selected))&&<NewcomerBadge/>}</b>
       <small>
        {isNewcomerProfile(selected)||!shownPublicRating(selected)
         ? `Newcomer · ${selected.completedProjects||0} projects`
         : <><StarIcon filled size={11}/> {shownPublicRating(selected)} (Teammate avg) · {selected.completedProjects||0} projects</>}
       </small>
       {selected.skills?.length>0&&(
        <div className="tags">
         {selected.skills.slice(0,4).map(s=><span className="tag role-star-tag" key={s.role}>{s.role}</span>)}
        </div>
       )}
      </div>
     </div>
     <label className="about-label">
      Project idea
      <textarea
       maxLength={500}
       rows={4}
       value={idea}
       onChange={e=>setIdea(e.target.value)}
       placeholder={project
        ? 'Explain how their role fits into the active team and what you are building next...'
        : 'Example: A 4-week cozy web puzzle game — I will handle programming and would love your help on visuals.'}
      />
      <span className={idea.trim().length>=10?'char-hint ok':'char-hint'}>
       {idea.trim().length<10?`${10-idea.trim().length} more characters needed · `:''}{idea.length} / 500
      </span>
     </label>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>setModal('')}>Cancel</button>
      <button type="button" className="button" disabled={inviteBusy||idea.trim().length<10} onClick={sendInvite}>
       {inviteBusy?'Sending...':(project?'Send team invite':'Send invitation')}
      </button>
     </div>
    </Modal>
   )}

   {modal==='composeInvite'&&(
    <Modal onClose={()=>setModal('')}>
     <h2>Send a new invitation</h2>
     <p className="muted">Pick an available member and write a short pitch for your project.</p>
     {!selected?(
      <>
       <div className="search-input-box compose-search">
        <svg className="role-search-icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
         <circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" strokeWidth="2"/>
         <path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
        </svg>
        <input
         type="text"
         className="search-text-input"
         placeholder="Search available members by name or role..."
         value={composeQuery}
         onChange={e=>setComposeQuery(e.target.value)}
         autoFocus
        />
       </div>
       <div className="compose-list">
        {searchLoading&&!composeCandidates.length?(
         <div className="tiny-muted compose-empty">Loading available members...</div>
        ):composeCandidates.length?(
         composeCandidates.map(p=>{
          const st=getInviteStateForPerson(p.id);
          return (
           <button
            type="button"
            className="compose-member-row"
            key={p.id}
            disabled={st==='sent'||st==='received'}
            onClick={()=>setSelected(p)}
           >
            <UserAvatar person={p} className="person-avatar"/>
            <span className="compose-member-copy">
             <b>{p.username}</b>
             <small>{(p.skills||[]).slice(0,3).map(s=>s.role).join(' · ')||'No roles listed'}</small>
            </span>
            <span className="compose-member-right">
             {st==='sent'
              ? <span className="tag">Invited</span>
              : st==='received'
               ? <span className="tag need">Invited you</span>
               : (isNewcomerProfile(p)||!shownPublicRating(p))
                ? <NewcomerBadge/>
                : <span className="invite-mini-rating"><StarIcon filled size={11}/> {shownPublicRating(p)}</span>}
            </span>
           </button>
          );
         })
        ):(
         <div className="tiny-muted compose-empty">No matching available members found.</div>
        )}
       </div>
       <div className="modalfoot">
        <button type="button" className="button ghost" onClick={()=>setModal('')}>Close</button>
       </div>
      </>
     ):(
      <>
       <div className="invite-target-card">
        <UserAvatar person={selected} className="person-avatar"/>
        <div className="invite-target-copy">
         <b className="person-name-row">{selected.username} {(isNewcomerProfile(selected)||!shownPublicRating(selected))&&<NewcomerBadge/>}</b>
         <small>
          {isNewcomerProfile(selected)||!shownPublicRating(selected)
           ? `Newcomer · ${selected.completedProjects||0} projects`
           : <><StarIcon filled size={11}/> {shownPublicRating(selected)} (Teammate avg) · {selected.completedProjects||0} projects</>}
         </small>
        </div>
        <button type="button" className="textbtn" onClick={()=>setSelected(null)}>Change</button>
       </div>
       <label className="about-label">
        Project idea
        <textarea
         maxLength={500}
         rows={4}
         value={idea}
         onChange={e=>setIdea(e.target.value)}
         placeholder="Describe what you want to build and why you'd like to team up..."
         autoFocus
        />
        <span className={idea.trim().length>=10?'char-hint ok':'char-hint'}>
         {idea.trim().length<10?`${10-idea.trim().length} more characters needed · `:''}{idea.length} / 500
        </span>
       </label>
       <div className="modalfoot">
        <button type="button" className="button ghost" onClick={()=>setSelected(null)}>Back</button>
        <button type="button" className="button" disabled={inviteBusy||idea.trim().length<10} onClick={sendInvite}>
         {inviteBusy?'Sending...':(project?'Send team invite':'Send invitation')}
        </button>
       </div>
      </>
     )}
    </Modal>
   )}

   {modal==='ratings'&&ratingProject&&(
    <Modal onClose={()=>setModal('')}>
     <h2>Rate your teammates</h2>
     <p>Shown in <b>chronological order</b> of when you worked together. Only teammates whose time on <b>{ratingProject.name}</b> overlapped with yours can be rated.</p>
     {ratingModalData.ratable.length?(
      <div className="rating-chrono-list">
       {ratingModalData.ratable.map(m=>(
        <div className="rating-chrono-row" key={m.id}>
         <div className="rating-chrono-info">
          <div className="nominate-title-row">
           <b>{m.username}</b>
           {m.leftReason==='kicked'&&<span className="tag prohibited">Removed (3/5)</span>}
           {m.leftAt&&m.leftReason!=='kicked'&&<span className="tag">Left early</span>}
           {!m.leftAt&&<span className="tag need">Stayed to end</span>}
          </div>
          <small className="tiny-muted">
           On project: {formatTenureStamp(m.joinedAt)} → {m.leftAt?formatTenureStamp(m.leftAt):(ratingProject.completed_at?formatTenureStamp(ratingProject.completed_at):'closed')}
          </small>
          {m.overlapStart&&m.overlapEnd&&(
           <small className="overlap-pill">
            Overlap: {formatTenureStamp(m.overlapStart)} → {formatTenureStamp(m.overlapEnd)} ({formatOverlapDuration(m.overlapDurationMs)})
           </small>
          )}
         </div>
         <select
          className="rating-select"
          value={ratingDraft[m.id]||''}
          onChange={e=>setRatingDraft(v=>({...v,[m.id]:e.target.value}))}
         >
          <option value="">Rate…</option>
          {[5,4,3,2,1].map(n=><option key={n} value={n}>{n} ★</option>)}
         </select>
        </div>
       ))}
      </div>
     ):(
      <div className="empty compact-empty">
       <b>No eligible teammates to rate yet.</b>
       <p className="tiny-muted">Ratings unlock chronologically once a shared stint ends (when you leave, a teammate leaves, or the project closes).</p>
      </div>
     )}
     {ratingModalData.nonOverlapping.length>0&&(
      <div className="non-overlap-box">
       <h4>Did not overlap with your time (cannot be rated)</h4>
       {ratingModalData.nonOverlapping.map(m=>(
        <div className="non-overlap-row" key={m.id}>
         <span><b>{m.username}</b></span>
         <small>{formatTenureStamp(m.joinedAt)} → {m.leftAt?formatTenureStamp(m.leftAt):'active/closed'}</small>
        </div>
       ))}
      </div>
     )}
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>setModal('')}>Later</button>
      {ratingModalData.ratable.length>0&&(
       <button type="button" className="button" disabled={ratingBusy} onClick={submitRatings}>
        {ratingBusy?'Saving...':'Submit ratings'}
       </button>
      )}
     </div>
    </Modal>
   )}

   {modal==='kick'&&project&&kickTarget&&(()=>{
    const th=kickVoteThreshold(project.members.length);
    return (
     <Modal onClose={()=>{setModal('');setKickTarget(null);}}>
      <h2>Start 3/5 removal vote</h2>
      <p>Propose removing <b>{kickTarget.username}</b> from <b>{project.name}</b>. Removal requires at least <b>{th.needed} of {th.total} active members</b> ({Math.round((th.needed/th.total)*100)}% ≥ 60% = 3/5) voting yes.</p>
      <div className="noticebar">
       Your <b>Yes</b> vote is counted automatically. <b>{kickTarget.username}</b> will not be able to vote on their own removal, and if removed their combined roles will be cleared from the team immediately.
      </div>
      <label className="about-label">
       Reason <span>Optional, shown to team members</span>
       <textarea
        maxLength={300}
        value={kickReason}
        onChange={e=>setKickReason(e.target.value)}
        placeholder="Briefly explain why you are proposing this vote..."
       />
      </label>
      <div className="modalfoot">
       <button type="button" className="button ghost" onClick={()=>{setModal('');setKickTarget(null);}}>Cancel</button>
       <button type="button" className="button vote-btn-no-active" disabled={kickBusyId===kickTarget.id} onClick={startKickVote}>
        {kickBusyId===kickTarget.id?'Starting...':`Start vote (1/${th.needed} yes)`}
       </button>
      </div>
     </Modal>
    );
   })()}

   {modal==='leaveConfirm'&&project&&(
    <Modal onClose={()=>setModal('')}>
     <h2>Leave {project.name}?</h2>
     <p>You can leave any active project whenever you want—no team vote required.</p>
     <div className="noticebar">
      Leaving records your exit time so you can rate teammates whose time on this project overlapped with yours. Your roles will immediately be removed from the team's combined matchmaking profile.
     </div>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>setModal('')}>Stay on team</button>
      <button type="button" className="button vote-btn-no-active" disabled={leaveBusy} onClick={leaveProject}>
       {leaveBusy?'Leaving...':'Leave project now'}
      </button>
     </div>
    </Modal>
   )}

   {modal==='team'&&selectedTeam&&(()=>{
    const modalTeamRating=getPublicTeamRating(selectedTeam.teamProfile,selectedTeam.members||[]);
    return (
     <Modal onClose={()=>setModal('')}>
      <div className="profileModalHead">
       <span className="team-emblem lg">{(selectedTeam.name||'T').slice(0,2).toUpperCase()}</span>
       <div>
        <h2>{selectedTeam.name}</h2>
        <p className="person-name-row">
         {(selectedTeam.teamProfile?.memberCount||selectedTeam.members?.length||0)} members
         {' · '}
         {modalTeamRating.avgRating!==null
          ? `★ ${modalTeamRating.avgRating.toFixed(1)} avg rating${modalTeamRating.newcomerCount>0?` (${modalTeamRating.newcomerCount} newcomer${modalTeamRating.newcomerCount===1?'':'s'})`:''}`
          : <NewcomerBadge title="No teammates on this crew have received ratings from 3 projects yet"/>}
        </p>
       </div>
      </div>
      <div className="invite-idea-box" style={{margin:'10px 0 14px'}}>
       <span className="invite-idea-label">Project idea</span>
       <p>{selectedTeam.idea}</p>
      </div>
      <TeamProfileBreakdown teamProfile={selectedTeam.teamProfile||computeTeamProfile(selectedTeam.members||[])}/>
      <div className="team-modal-members">
       <h4>Team members</h4>
       {(selectedTeam.members||[]).map(m=>{
        const mp=shownPublicRating(m);
        const mn=isNewcomerProfile(m)||!mp;
        return (
         <button type="button" className="member-row" key={m.id} onClick={()=>{setModal('');openProfile(m);}}>
          <UserAvatar person={m} className="person-avatar"/>
          <span className="member-row-copy">
           <b className="person-name-row">{m.username} {mn&&<NewcomerBadge/>}</b>
           <small>{(m.skills||[]).map(s=>s.role).join(' · ')}</small>
          </span>
          <span className="ratingbox">{mn?'Newcomer':`★ ${mp}`}</span>
         </button>
        );
       })}
      </div>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>setModal('')}>Close</button>
      {!project&&(
       selectedTeam.joinRequestStatus==='voting'?(
        <button type="button" className="button ghost" disabled={joinBusyId===selectedTeam.id} onClick={()=>withdrawJoinRequest(selectedTeam)}>
         {joinBusyId===selectedTeam.id?'Updating...':'Withdraw request'}
        </button>
       ):(
        <button type="button" className="button" disabled={joinBusyId===selectedTeam.id} onClick={()=>requestJoinTeam(selectedTeam)}>
         {joinBusyId===selectedTeam.id?'Sending...':'Request to join team'}
        </button>
       )
      )}
     </div>
     </Modal>
    );
   })()}

   {modal==='nominate'&&project&&(
    <Modal onClose={()=>setModal('')}>
     <h2>Propose someone to invite by vote</h2>
     <p>Pick an available member to put up for a majority team vote ({Math.floor(project.members.length/2)+1} of {project.members.length} yes needed). If approved, they will receive a team invitation. Your Yes vote is counted automatically.</p>
     <div className="nominate-controls">
      <input
       value={nominateQuery}
       onChange={e=>setNominateQuery(e.target.value)}
       placeholder="Search by username, role, or bio..."
       autoFocus
      />
      <label className="nominate-toggle">
       <input
        type="checkbox"
        checked={nominateHideConflicts}
        onChange={e=>setNominateHideConflicts(e.target.checked)}
       />
       <span>Hide prohibited-role conflicts</span>
      </label>
     </div>
     <div className="nominate-list">
      {searchLoading&&!nominateCandidates.length?(
       <div className="empty compact-empty">Loading available members...</div>
      ):nominateCandidates.length?(
       nominateCandidates.map(({person:p,match,hasConflict,conflictText,inQueue})=>(
        <div className={`nominate-row${hasConflict?' conflicted':''}`} key={p.id}>
         <UserAvatar person={p} className="person-avatar vote-avatar"/>
         <div className="nominate-copy">
          <div className="nominate-title-row">
           <b>{p.username}</b>
           {isNewcomerProfile(p)||!shownPublicRating(p)
            ? <><NewcomerBadge/><span className="tiny-muted">· {p.completedProjects||0} proj</span></>
            : <span className="tiny-muted">★ {shownPublicRating(p)} · {p.completedProjects||0} proj</span>}
           {!hasConflict&&match?.fillsRequired&&<span className="match-type-badge req">Fills required</span>}
           {!hasConflict&&!match?.fillsRequired&&match?.eligible&&<span className="match-type-badge opt">Fills optional</span>}
          </div>
          {p.skills?.length>0&&(
           <small className="nominate-skills">{p.skills.slice(0,4).map(s=>s.role).join(' · ')}</small>
          )}
          {hasConflict&&<small className="nominate-conflict">{conflictText}</small>}
         </div>
         <div className="nominate-action">
          {inQueue?(
           <span className="tag need">In vote</span>
          ):(
           <button
            type="button"
            className="button small"
            disabled={hasConflict||nominateBusyId===p.id}
            onClick={()=>nominatePerson(p)}
           >
            {nominateBusyId===p.id?'Adding...':'Propose'}
           </button>
          )}
         </div>
        </div>
       ))
      ):(
       <div className="empty compact-empty">
        <b>No matching available members.</b>
        <p className="tiny-muted">{nominateHideConflicts?'Try clearing your search or unchecking "Hide prohibited-role conflicts".':'Everyone available is already on your team or doesn’t match your search.'}</p>
       </div>
      )}
     </div>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>setModal('')}>Done</button>
     </div>
    </Modal>
   )}

   {modal==='continueProject'&&continueTarget&&(
    <Modal onClose={()=>{setModal('');setContinueTarget(null);}}>
     <h2>{continueTarget.mode==='project'?`Continue after ${continueTarget.sourceLabel}`:'Start a new project with past teammates'}</h2>
     <p className="muted">Choose a name, write your updated idea, and pick which available past teammates to bring onto the new encrypted workspace.</p>
     <label className="about-label">
      Project name
      <input
       value={continueTarget.name}
       maxLength={120}
       onChange={e=>setContinueTarget(t=>t?{...t,name:e.target.value}:t)}
       placeholder="Enter project name..."
       autoFocus
      />
     </label>
     <label className="about-label">
      Project idea
      <textarea
       rows={3}
       maxLength={500}
       value={continueTarget.idea}
       onChange={e=>setContinueTarget(t=>t?{...t,idea:e.target.value}:t)}
       placeholder="What are you building next?"
      />
     </label>
     <div className="about-label">
      Teammates ({(continueTarget.selectedIds||[]).length} selected)
      <div className="continue-member-list">
       {continueTarget.options.map(opt=>{
        const checked=(continueTarget.selectedIds||[]).includes(opt.id);
        const optPublic=shownPublicRating(opt);
        const optNewcomer=isNewcomerProfile(opt)||!optPublic;
        return (
         <label className={`continue-member-option${opt.busyOnProject?' disabled':''}`} key={opt.id}>
          <input
           type="checkbox"
           checked={checked}
           disabled={Boolean(opt.busyOnProject)}
           onChange={()=>{
            setContinueTarget(t=>{
             if(!t)return t;
             const curr=t.selectedIds||[];
             const next=curr.includes(opt.id)?curr.filter(x=>x!==opt.id):[...curr,opt.id];
             return {...t,selectedIds:next};
            });
           }}
          />
          <UserAvatar person={opt} className="person-avatar vote-avatar"/>
          <span className="member-row-copy">
           <b className="person-name-row">{opt.username} {optNewcomer&&<NewcomerBadge/>}</b>
           <small>
            {opt.busyOnProject
             ? 'Currently in another active project'
             : ((opt.skills||[]).slice(0,3).map(s=>s.role).join(' · ')||'Past teammate')}
           </small>
          </span>
         </label>
        );
       })}
      </div>
     </div>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>{setModal('');setContinueTarget(null);}}>Cancel</button>
      <button
       type="button"
       className="button"
       disabled={continueBusy||!continueTarget.name.trim()||!(continueTarget.selectedIds||[]).length}
       onClick={submitContinueProject}
      >
       {continueBusy?'Starting...':'Start project'}
      </button>
     </div>
    </Modal>
   )}

   {modal==='blockConfirm'&&blockConfirmTarget&&(
    <Modal onClose={()=>{setModal('');setBlockConfirmTarget(null);}}>
     <h2>Block {blockConfirmTarget.username}?</h2>
     <p>Are you sure you want to block <b>{blockConfirmTarget.username}</b>?</p>
     <div className="modal-danger-note">
      Blocking hides both of your profiles from suggestions, search, and team recommendations, closes any pending or "Chat first" invitations between you, and prevents direct messages or team invitations. You can unblock them anytime from <b>My profile</b>.
     </div>
     <div className="modalfoot">
      <button type="button" className="button ghost" onClick={()=>{setModal('');setBlockConfirmTarget(null);}}>Cancel</button>
      <button
       type="button"
       className="button vote-btn-no-active"
       disabled={blockBusyId===blockConfirmTarget.id}
       onClick={()=>blockUser(blockConfirmTarget)}
      >
       {blockBusyId===blockConfirmTarget.id?'Blocking...':`Block ${blockConfirmTarget.username}`}
      </button>
     </div>
    </Modal>
   )}

   {modal==='report'&&(
    <Modal onClose={()=>setModal('person')}>
     <h2>Report profile</h2>
     <p>Reports help keep the community respectful.</p>
     <textarea className="report-input" value={reportText} onChange={e=>setReportText(e.target.value)} placeholder="What happened?"/>
     <div className="modalfoot">
      <button className="button ghost" onClick={()=>setModal('person')}>Cancel</button>
      <button className="button" onClick={submitReport}>Send report</button>
     </div>
    </Modal>
   )}

   {notice&&<div className="toast">{notice}</div>}
  </div>
 );
}

function ProfileDetails({person,isSelf=false}){
 const skills=normalizeSkills(person.skills);
 const requirements=normalizeRequirements(person.requirements);
 const optionalRequirements=normalizeRequirements(person.optionalRequirements);
 const prohibitedRoles=normalizeProhibited(person.prohibitedRoles);
 const hasAnyLookingFor=requirements.length||optionalRequirements.length||prohibitedRoles.length;
 return (
  <div className="profile-modal-block">
   <h3>{isSelf?'Roles & self-assessed ratings (private)':'Roles'}</h3>
   {isSelf&&(
    <p className="tiny-muted" style={{margin:'-4px 0 8px'}}>
     Only you can see your self-assessed role ratings. The server uses them for matching while other users see your role names and a <b>Newcomer</b> tag until you receive ratings from {MIN_RATED_PROJECTS_FOR_PUBLIC_RATING} projects.
    </p>
   )}
   {skills.length?(
    <div className={isSelf?'role-rating-list':'tags'}>
     {isSelf
      ? skills.map(s=>(
         <div className="role-rating-item" key={s.role}>
          <span>{s.role}</span>
          {s.selfRating!==null
           ? <StarBadge value={s.selfRating} suffix={` · ${SKILL_LEVELS[s.selfRating]}`}/>
           : <span className="tiny-muted">Private</span>}
         </div>
        ))
      : skills.map(s=>(
         <span className="tag role-star-tag" key={s.role}>{s.role}</span>
        ))}
    </div>
   ):<p>No roles added yet.</p>}
   <h3>Looking for</h3>
   {hasAnyLookingFor?(
    <div className="looking-for-summary">
     <div className="looking-subsection">
      <h4>Required roles</h4>
      {requirements.length?(
       <div className="role-rating-list">
        {requirements.map(r=>(
         <div className="role-rating-item need" key={r.role}>
          <span>{r.role}</span>
          <StarBadge value={r.minRating} suffix={r.minRating===5?' only':' min'}/>
         </div>
        ))}
       </div>
      ):<p className="tiny-muted">None listed.</p>}
     </div>
     <div className="looking-subsection">
      <h4>Optional roles</h4>
      {optionalRequirements.length?(
       <div className="role-rating-list">
        {optionalRequirements.map(r=>(
         <div className="role-rating-item optional" key={r.role}>
          <span>{r.role}</span>
          <StarBadge value={r.minRating} suffix={r.minRating===5?' only':' min'}/>
         </div>
        ))}
       </div>
      ):<p className="tiny-muted">None listed.</p>}
     </div>
     <div className="looking-subsection">
      <h4>Prohibited roles</h4>
      {prohibitedRoles.length?(
       <div className="tags">
        {prohibitedRoles.map(role=><span className="tag prohibited" key={role}>{role}</span>)}
       </div>
      ):<p className="tiny-muted">None listed.</p>}
     </div>
    </div>
   ):<p>No teammate preferences listed.</p>}
   <h3>About</h3>
   <p>{person.about||'No description added.'}</p>
  </div>
 );
}
