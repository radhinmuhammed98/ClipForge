# ClipForge — Cloud-First AI Video Clipping SaaS

> A high-performance, polished alternative to OpusClip that lets creators submit video sources, discover viral moments using AI, automatically generate vertical 9:16 shorts, apply animated dynamic captions, and export ready-to-publish videos.

---

## ⚡ Architectural Principles

1. **Zero Client-Side Video Processing**:
   Video transcoding, cropping, and FFmpeg encoding run exclusively on remote cloud GPU containers. Your browser stays light, fast, and does not drain battery or freeze CPUs with heavy WebAssembly renders.
2. **Strict API Key Isolation**:
   No secret credentials (Supabase service-role keys, Gemini API keys, OpenRouter secrets) are exposed to client-side code. The frontend communicates exclusively with Supabase using Row Level Security (RLS) via the public anon key.
3. **Decoupled AI Discovery & Rendering**:
   AI transcript extraction and virality scoring (Gemini 2.5 Flash / OpenRouter) run as a separate pipeline stage from FFmpeg video rendering via asynchronous `worker_jobs`.
4. **Honest Engineering & Real Pipeline States**:
   No fake simulated AI outputs or pseudo-processing. Milestone M02 provides real cloud database persistence, authentic email authentication, direct private cloud storage uploads with live byte-level progress, and honest worker queue statuses.

---

## 🛠️ Technology Stack

- **Frontend**: React 18, TypeScript, Vite
- **Styling**: Tailwind CSS (Dark charcoal palette `#0A0B0E`, subtle purple/violet accents `#8B5CF6`)
- **Icons**: Lucide Icons
- **Backend & Database**: Supabase PostgreSQL with Row Level Security (RLS)
- **Authentication**: Supabase Auth (Email & Password, Profile sync trigger)
- **Storage**: Supabase Storage (Private `raw-videos` bucket with per-user RLS policies)
- **Job Orchestration**: Asynchronous `worker_jobs` queue in PostgreSQL
- **Future Processing Workers**: Cloud FFmpeg GPU Worker Pods + Gemini 2.5 Flash

---

## 🚀 Getting Started

### Prerequisites

- Node.js `v18.0.0` or higher
- npm `v9.0.0` or higher
- (Optional) Supabase project for live cloud persistence

### Installation

1. **Clone or enter the project repository**:
   ```bash
   cd Clipper
   ```

2. **Install dependencies**:
   ```bash
   npm install
   ```

3. **Configure Environment Variables**:
   Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
   Add your Supabase project credentials in `.env`:
   ```env
   VITE_SUPABASE_URL=https://your-project-id.supabase.co
   VITE_SUPABASE_ANON_KEY=your-supabase-public-anon-key
   VITE_SUPABASE_STORAGE_BUCKET=raw-videos
   ```
   *(Note: If left unconfigured, ClipForge automatically operates in local sandbox mode with full UI and offline mock storage so you can review the interface without errors).*

4. **Apply Database Migration**:
   Run the SQL migration in your Supabase Dashboard:
   - Navigate to **Supabase Dashboard** -> **SQL Editor**.
   - Open and execute the migration file:
     [`supabase/migrations/20261122000000_initial_schema.sql`](supabase/migrations/20261122000000_initial_schema.sql)
   - This creates the `profiles`, `projects`, `clips`, and `worker_jobs` tables, enables RLS, creates user triggers, and initializes the private `raw-videos` storage bucket.

5. **Start the development server**:
   ```bash
   npm run dev
   ```
   Open `http://localhost:3000` in your browser.

6. **Build for production**:
   ```bash
   npm run build
   ```

---

## 🔒 Security & Row Level Security (RLS)

All tables and storage objects enforce strict Row Level Security policies:

| Table / Bucket | Operation | RLS Policy Check | Purpose |
| :--- | :--- | :--- | :--- |
| **`public.profiles`** | SELECT, UPDATE | `auth.uid() = id` | Users can only inspect and modify their own studio profile. |
| **`public.projects`** | SELECT, INSERT, UPDATE, DELETE | `auth.uid() = user_id` | Enforces complete project isolation between creators. |
| **`public.clips`** | SELECT, INSERT, UPDATE, DELETE | `auth.uid() = user_id` | Generated clips are accessible only by the owning user. |
| **`public.worker_jobs`** | SELECT, INSERT | `auth.uid() = user_id` | Users can inspect status of their cloud queue jobs. |
| **`storage.raw-videos`** | INSERT, SELECT, DELETE | `(storage.foldername(name))[1] = auth.uid()::text` | Videos can only be uploaded, read, or deleted inside the user's private folder `raw-videos/{user_id}/*`. |

### Security Rules Enforced
1. **Never expose the service-role key**: Only the client-safe public anon key (`VITE_SUPABASE_ANON_KEY`) is used in Vite.
2. **Private Storage Bucket**: `raw-videos` has `public = false`. File access requires authentication.
3. **No client-supplied user ID trust**: RLS policies query `auth.uid()`, guaranteeing that forged user IDs in client requests fail immediately.
4. **Server-side validation**: Upload limit enforced at 2 GB (`file_size_limit: 2147483648`) and restricted to video MIME types.

---

## 📂 Project Structure

```
c:\Users\Ismail KV\Desktop\Clipper
├── .env.example                                      # Environment variable template
├── index.html                                        # HTML entry
├── package.json                                      # Dependencies and build scripts
├── postcss.config.js                                 # PostCSS config
├── tailwind.config.js                                # Tailwind charcoal + purple theme
├── tsconfig.json                                     # TypeScript config
├── vite.config.ts                                    # Vite bundler config
├── supabase/
│   └── migrations/
│       └── 20261122000000_initial_schema.sql         # M02 PostgreSQL schema, RLS & Storage policies
└── src/
    ├── App.tsx                                       # Main application state router & sync
    ├── index.css                                     # Tailwind directives & glow utilities
    ├── main.tsx                                      # React DOM root entry
    ├── components/
    │   ├── auth/
    │   │   └── AuthModal.tsx                         # Supabase Sign In / Sign Up modal
    │   ├── common/                                   # Reusable UI primitives (Badge, Button, Card, Input, Modal, ProgressBar, Select, Tabs)
    │   ├── dashboard/
    │   │   ├── PipelineStatusBanner.tsx              # Cloud backend status banner
    │   │   └── StatWidget.tsx                        # Telemetry metric cards
    │   ├── layout/                                   # Responsive layouts (AppLayout, Header, MobileNav, Sidebar)
    │   └── project/                                  # Project components (AspectRatioSelector, CaptionStyleSelector, ProjectCard, VideoSourceInput, WorkflowSelector)
    ├── contexts/
    │   └── AuthContext.tsx                           # Supabase Authentication state & session manager
    ├── pages/
    │   ├── DashboardPage.tsx                         # Overview, statistics, and recent projects
    │   ├── MyClipsPage.tsx                           # 9:16 Vertical shorts gallery & preview simulator
    │   ├── NewProjectPage.tsx                        # Video upload wizard with live upload progress
    │   ├── ProjectsPage.tsx                          # Project repository with storage object details
    │   └── SettingsPage.tsx                          # Studio settings & Supabase connection panel
    ├── services/
    │   ├── api.ts                                    # Cloud worker client contract
    │   ├── projectService.ts                         # Supabase DB & Storage operations (with fallback)
    │   ├── supabase.ts                               # Supabase client wrapper & path helpers
    │   └── validation.ts                             # Video URL & file size/format validator
    ├── types/
    │   └── index.ts                                  # TypeScript domain types & interfaces
    └── utils/
        ├── cn.ts                                     # Tailwind class merger
        └── formatters.ts                             # Duration, file size, and date formatters
```

---

## 🎯 Milestones Progress

### Milestone M01 (Frontend Foundation) — Completed
- [x] Dashboard layout with sidebar navigation and mobile drawer.
- [x] Dark charcoal styling with subtle violet accents and refined typography.
- [x] Video source selection (URL validator and drag-and-drop file picker).
- [x] Vertical 9:16 primary output ratio selector with visual framing simulator.
- [x] Workflow choice (Curate & Review First vs Auto-Clip & Render).
- [x] Animated caption presets (Hormozi, Hyper Glow, Karaoke Wave, Minimal Clean).
- [x] My Clips library with virality scores (0-100) and phone preview modal.

### Milestone M02 (Real Backend Foundation) — Completed
- [x] **Supabase Client Integration**: Clean, secure initialization via `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
- [x] **Email Authentication**: Complete sign up, sign in, sign out, and auto-profile provisioning via triggers.
- [x] **Database Schema Migrations**: Production-ready SQL script for `profiles`, `projects`, `clips`, and `worker_jobs`.
- [x] **Row Level Security (RLS)**: Enforced across all tables and private storage objects.
- [x] **Cloud Video Storage Uploads**: Direct client-to-storage upload to private bucket `raw-videos` with per-user isolation (`raw-videos/{user_id}/*`).
- [x] **Upload Progress & Error Handling**: Byte-level upload progress tracking (0% -> 100%) and error handling.
- [x] **Metadata & Storage Path Persistence**: Saves `storage_path`, `file_name`, `file_size`, and `file_type` in `projects` table.
- [x] **Upload Status Display**: Live upload status badges and storage path details in dashboard, project cards, and modals.
- [x] **Session Persistence**: Projects and settings persist across page refreshes and browser sessions.
