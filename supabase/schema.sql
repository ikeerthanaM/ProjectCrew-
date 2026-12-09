-- ProjectCrew starter schema. Apply in Supabase SQL Editor.
create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key default gen_random_uuid(),
  username text not null,
  username_key text generated always as (lower(trim(username))) stored unique,
  password_hash text not null default 'supabase-auth',
  about text not null default '',
  profile_complete boolean not null default false,
  rating numeric(3,2) not null default 0.00,
  completed_projects integer not null default 0,
  avatar_url text,
  avatar_visibility text not null default 'public' check (avatar_visibility in ('public','team_only','selected_people')),
  created_at timestamptz not null default now()
);

create table if not exists public.avatar_allowed_viewers (
  owner_user_id uuid not null references public.profiles(id) on delete cascade,
  viewer_user_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key(owner_user_id, viewer_user_id),
  check(owner_user_id <> viewer_user_id)
);
create index if not exists avatar_allowed_viewers_viewer on public.avatar_allowed_viewers(viewer_user_id);

create table if not exists public.skills (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  role text not null,
  self_rating integer not null default 3 check (self_rating between 1 and 5),
  unique(profile_id, role)
);
create table if not exists public.requirements (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  role text not null,
  kind text not null default 'required' check (kind in ('required','optional','prohibited')),
  min_rating integer check (
    (kind = 'prohibited' and min_rating is null) or
    (kind in ('required','optional') and min_rating between 1 and 5)
  ),
  unique(profile_id, role)
);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  idea text not null default '',
  status text not null default 'active' check (status in ('active','completed','dissolved')),
  created_by uuid not null references public.profiles(id),
  offered_roles jsonb not null default '[]'::jsonb,
  required_roles jsonb not null default '[]'::jsonb,
  optional_roles jsonb not null default '[]'::jsonb,
  prohibited_roles jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create table if not exists public.project_members (
  project_id uuid not null references public.projects(id) on delete cascade,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  left_reason text check (left_reason in ('left','kicked')),
  primary key(project_id, profile_id)
);
create index if not exists project_members_active_profile on public.project_members(profile_id) where left_at is null;

create table if not exists public.invites (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  idea text not null default '',
  source text not null check (source in ('suggestion','search','team')),
  status text not null default 'pending' check (status in ('pending','accepted','chat_only','passed','expired')),
  created_at timestamptz not null default now(),
  responded_at timestamptz,
  check(sender_id <> recipient_id)
);
create index if not exists invites_recipient_status on public.invites(recipient_id,status,created_at desc);

create table if not exists public.join_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  candidate_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'voting' check (status in ('voting','selected','not_selected','candidate_declined')),
  origin text not null default 'applicant' check (origin in ('applicant','proposal')),
  proposed_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  unique(project_id,candidate_id)
);
create table if not exists public.join_votes (
  request_id uuid not null references public.join_requests(id) on delete cascade,
  voter_id uuid not null references public.profiles(id) on delete cascade,
  approve boolean not null,
  created_at timestamptz not null default now(),
  primary key(request_id,voter_id)
);

create table if not exists public.project_messages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  sender_id uuid references public.profiles(id) on delete set null,
  body text not null check (char_length(trim(body)) between 1 and 12000),
  kind text not null default 'message' check (kind in ('message','system')),
  created_at timestamptz not null default now()
);
create index if not exists project_messages_project_created on public.project_messages(project_id,created_at asc);

create table if not exists public.invite_messages (
  id uuid primary key default gen_random_uuid(),
  invite_id uuid not null references public.invites(id) on delete cascade,
  sender_id uuid references public.profiles(id) on delete set null,
  body text not null check (char_length(trim(body)) between 1 and 12000),
  kind text not null default 'message' check (kind in ('message','system')),
  created_at timestamptz not null default now()
);
create index if not exists invite_messages_invite_created on public.invite_messages(invite_id,created_at asc);

create table if not exists public.user_chat_keys (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  public_key jsonb not null,
  wrapped_private_key jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.chat_room_keys (
  room_type text not null check (room_type in ('project','invite','direct')),
  room_id uuid not null,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  key_version integer not null check (key_version >= 1),
  sender_id uuid not null references public.profiles(id) on delete cascade,
  sender_public_key jsonb not null,
  iv text not null,
  wrapped_key text not null,
  created_at timestamptz not null default now(),
  primary key (room_type, room_id, recipient_id, key_version)
);
create index if not exists chat_room_keys_room_recipient on public.chat_room_keys(room_type, room_id, recipient_id);

create table if not exists public.project_close_votes (
  project_id uuid not null references public.projects(id) on delete cascade,
  voter_id uuid not null references public.profiles(id) on delete cascade,
  mode text not null check (mode in ('completed','dissolved')),
  created_at timestamptz not null default now(),
  primary key(project_id,voter_id)
);

create table if not exists public.project_kick_proposals (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  target_id uuid not null references public.profiles(id) on delete cascade,
  initiated_by uuid not null references public.profiles(id) on delete cascade,
  reason text not null default '',
  status text not null default 'voting' check (status in ('voting','passed','rejected','cancelled')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  check(target_id <> initiated_by)
);
create index if not exists project_kick_proposals_project_status on public.project_kick_proposals(project_id,status);

create table if not exists public.project_kick_votes (
  proposal_id uuid not null references public.project_kick_proposals(id) on delete cascade,
  voter_id uuid not null references public.profiles(id) on delete cascade,
  approve boolean not null,
  created_at timestamptz not null default now(),
  primary key(proposal_id,voter_id)
);

create table if not exists public.project_ratings (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  rater_id uuid not null references public.profiles(id) on delete cascade,
  rated_id uuid not null references public.profiles(id) on delete cascade,
  score integer not null check(score between 1 and 5),
  created_at timestamptz not null default now(),
  unique(project_id,rater_id,rated_id),
  check(rater_id <> rated_id)
);
create index if not exists project_ratings_rated on public.project_ratings(rated_id);

create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  reported_id uuid not null references public.profiles(id) on delete cascade,
  reason text not null,
  created_at timestamptz not null default now(),
  check(reporter_id <> reported_id)
);

create table if not exists public.user_blocks (
  blocker_id uuid not null references public.profiles(id) on delete cascade,
  blocked_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists user_blocks_blocked on public.user_blocks(blocked_id);

create table if not exists public.direct_conversations (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references public.profiles(id) on delete cascade,
  user_b uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (user_a, user_b),
  check (user_a < user_b)
);
create index if not exists direct_conversations_user_a on public.direct_conversations(user_a);
create index if not exists direct_conversations_user_b on public.direct_conversations(user_b);

create table if not exists public.direct_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.direct_conversations(id) on delete cascade,
  sender_id uuid references public.profiles(id) on delete set null,
  body text not null check (char_length(trim(body)) between 1 and 12000),
  kind text not null default 'message' check (kind in ('message','system')),
  created_at timestamptz not null default now()
);
create index if not exists direct_messages_conv_created on public.direct_messages(conversation_id, created_at asc);

-- The API uses SUPABASE_SERVICE_ROLE_KEY server-side and enforces access in Node.
-- Never put the service key in Vite/client variables. Keep RLS enabled for any direct client use.
alter table public.profiles enable row level security;
alter table public.skills enable row level security;
alter table public.requirements enable row level security;
alter table public.projects enable row level security;
alter table public.project_members enable row level security;
alter table public.invites enable row level security;
alter table public.join_requests enable row level security;
alter table public.join_votes enable row level security;
alter table public.project_messages enable row level security;
alter table public.invite_messages enable row level security;
alter table public.user_chat_keys enable row level security;
alter table public.chat_room_keys enable row level security;
alter table public.project_close_votes enable row level security;
alter table public.project_kick_proposals enable row level security;
alter table public.project_kick_votes enable row level security;
alter table public.project_ratings enable row level security;
alter table public.reports enable row level security;
alter table public.user_blocks enable row level security;
alter table public.direct_conversations enable row level security;
alter table public.direct_messages enable row level security;
alter table public.avatar_allowed_viewers enable row level security;

-- Initial rating is the average of self-assessed skill ratings until teammate ratings have been received from 3 distinct projects; then average each rated project's teammate scores.
create or replace function public.refresh_profile_rating(target uuid)
returns void language plpgsql security definer set search_path=public as $$
declare n integer; rated_n integer; avg_score numeric; skill_avg numeric;
begin
  select avg(self_rating)::numeric into skill_avg from public.skills where profile_id=target;
  select count(distinct p.id) into n
  from public.projects p
  join public.project_members pm on pm.project_id=p.id and pm.profile_id=target
  where p.status in ('completed','dissolved') or pm.left_at is not null;

  with rated_projects as (
    select r.project_id, avg(r.score)::numeric as project_rating
    from public.project_ratings r
    where r.rated_id=target
    group by r.project_id
  ) select count(*), avg(project_rating) into rated_n, avg_score from rated_projects;

  update public.profiles
  set completed_projects=coalesce(n, 0),
      rating=round(coalesce(case when coalesce(rated_n, 0) >= 3 and avg_score is not null then avg_score else skill_avg end, 0), 2)
  where id=target;
end $$;
