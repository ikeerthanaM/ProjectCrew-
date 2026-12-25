# ProjectCrew

A full-stack **React + Express + Supabase** app for matching people to build projects together based on complementary roles, skill ratings, and team preferences. Includes an interactive browser demo mode so you can explore the app before connecting Supabase.

## Main Features

- **Accounts & Profiles**: Pseudonymous usernames, Argon2id password hashing, in-memory Bearer JWT auth, and editable bios.
- **Roles & Preferences**: Categorized role picker for offered roles (1–5★ self-assessed ratings), required roles, optional roles, and prohibited roles.
- **Matching & Search**: Reciprocal exact matching for people suggestions, combined team-profile matching for active teams, and filterable open search.
- **Invitations**: Send individual or team invitations with a project idea. Recipients can accept, pass, or start a chat-first conversation.
- **Project Lifecycle & Governance**:
  - Join requests and member nominations with majority voting and tie-breaking.
  - Unanimous finish/dissolve closure votes.
  - 3/5 majority removal (kick) votes.
  - Leave anytime and **Continue together** to start a new project with past teammates.
- **Ratings & Newcomer Status**: New users appear as **Newcomer** until completing 3 rated projects, then display teammate-averaged ratings across overlapping project stints.
- **Profile Pictures & Privacy**: JPEG/PNG/WEBP avatar uploads (up to 2 MB) stored in Supabase Storage with 3-tier visibility (`public`, `team_only`, `selected_people`) and initials fallback.
- **Blocking, Reports & Past Teammates**: Block/unblock users across search, suggestions, invites, votes, and chats; report profiles; browse and reconnect with past teammates.
- **Encrypted Chat**: Client-side end-to-end encryption (`ECDH-P256 + AES-256-GCM`) for invite, project, and direct messages when connected to the API.
- **Custom Color Palettes**: User-selectable palettes persisted in the browser (**Forest**, **Sage Paper**, **Warm Sand**, **Ocean Slate**, **Dusk Plum**).

## Quick Start

### Run the demo
```bash
npm install
npm run dev
```
Open the app and choose **Try the interactive demo**. Demo data is stored locally in the browser.

### Connect Supabase
1. Create a Supabase project and run `supabase/schema.sql` in the SQL Editor.
2. Copy `.env.example` to `.env` and fill in `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and a long random `JWT_SECRET`.
3. Run `npm install` and `npm run dev`.
4. Optionally seed/clean test accounts with `npm run seed:test -- --count=30` and `npm run seed:cleanup`.

Keep `SUPABASE_SERVICE_ROLE_KEY` and `JWT_SECRET` server-side only. Never commit `.env` files.

## NPM Scripts

- `npm run dev` — Build `client` and start `server`
- `npm start` — Start `server`
- `npm run dev:web` — Start Vite dev server (port `3000`, proxies `/api` to `:4000`)
- `npm run dev:api` — Start Express API with watch mode
- `npm run build` — Build `client` into `client/dist`
- `npm run seed:test` / `npm run seed:cleanup` — Create or remove Supabase test accounts

## Repository Structure

```text
.
├── .env.example                      # Environment variable template
├── .gitignore
├── LICENSE
├── README.md
├── metadata.json
├── package.json                      # Workspace config and root scripts
│
├── client/                           # React + Vite frontend (@projectcrew/client)
│   ├── index.html                    # HTML entry point
│   ├── package.json
│   ├── vite.config.js                # Vite server and API proxy config
│   ├── public/                       # Icons and web manifest
│   │   ├── apple-touch-icon.png
│   │   ├── favicon-32x32.png
│   │   ├── favicon.svg
│   │   ├── icon-512.png
│   │   └── site.webmanifest
│   └── src/
│       ├── main.jsx                  # React root entry point
│       ├── App.jsx                   # Views, demo mode, chat, governance, and modals
│       ├── styles.css                # Layout, components, palettes, and responsive styles
│       ├── api.js                    # Authenticated fetch helper (JSON + FormData)
│       ├── e2ee.js                   # Web Crypto E2EE helpers
│       ├── projectGovernance.js      # Shared vote tallies and tenure overlap math
│       ├── roles.js                  # Categorized role catalog
│       └── teamMatching.js           # Shared team role aggregation and matching engine
│
├── server/                           # Express API backend (@projectcrew/server)
│   ├── package.json
│   ├── src.js                        # Auth, matching, invites, voting, chat, avatars, and static serving
│   └── seed-test-accounts.js         # Bulk test account seeding script
│
├── supabase/
│   └── schema.sql                    # PostgreSQL tables, constraints, RLS policies, and rating function
│
└── .agents/                          # Engineering docs, skills, and workflows
    ├── agents.md
    ├── skills/
    └── workflows/
```

## Main Database Tables (`supabase/schema.sql`)

- **Users**: `profiles`, `avatar_allowed_viewers`, `skills`, `requirements`, `user_blocks`, `reports`
- **Projects**: `projects`, `project_members`, `invites`, `join_requests`, `join_votes`, `project_close_votes`, `project_kick_proposals`, `project_kick_votes`, `project_ratings`
- **Messaging & Keys**: `project_messages`, `invite_messages`, `direct_conversations`, `direct_messages`, `user_chat_keys`, `chat_room_keys`

## Main API Routes (`server/src.js`)

- **Health**: `GET /api/health`
- **Auth**: `POST /api/auth/register`, `login`, `refresh`, `logout`
- **Profile & Avatars**: `GET /api/me`, `PUT /api/me/profile`, `GET /api/profile/avatar-viewer-candidates`, `POST/DELETE /api/profile/avatar`
- **Discovery**: `GET /api/people/suggestions`, `GET /api/people/search`, `GET /api/teams/suggestions`
- **Invitations**: `POST /api/invites`, `GET /api/invites`, `GET /api/invites/sent`, `POST /api/invites/:id/respond`, `POST /api/projects/:id/invites`
- **Projects & Governance**: `GET /api/projects/current`, `history`, `POST /api/projects/continue-with-people`, `POST /api/projects/:id/continue`, `leave`, `finish-vote`, `finish`, `nominate`, `join-requests`, `resolve-join-vote`, `kick-votes`
- **Messaging & E2EE**: `GET/PUT /api/me/chat-key`, `GET /api/chat-keys/:roomType/:roomId`, `POST /api/chat-keys/:roomType/:roomId/share`, `GET/POST /api/invites/:id/messages`, `GET/POST /api/projects/:id/messages`, `GET/POST /api/direct-chats`, `GET/POST /api/direct-chats/:id/messages`
- **Safety & History**: `GET /api/past-teammates`, `GET/POST/DELETE /api/blocks`, `POST /api/projects/:id/ratings`, `POST /api/reports`

## Prototype Notes

Demo mode stores sample profiles, projects, votes, and chats in browser `localStorage`; **demo chat is not end-to-end encrypted**. Review production security (HTTPS, rate limiting, atomic transactions for concurrent votes/invites, account recovery, backups, and moderation) before launching to real users.
