# Crispy Factory — Spesifikasi Produk dan Arsitektur (MVP)

Status: draft untuk implementasi  
Target pembaca: AI coding agent yang akan membangun repo ini dari nol  
Bahasa dokumen: Indonesia  
Bahasa prompt untuk agent: English  
Nama proyek: `crispy-factory`

---

## 0. Keputusan yang sudah ditetapkan

Keputusan berikut adalah batasan MVP dan tidak perlu dipertanyakan lagi oleh implementer:

1. **CLI-only.** Tidak ada web UI, desktop app, atau GitHub issue intake. Semua intake item dan pengaturan dilakukan lewat CLI.
2. **Local daemon.** `crispy serve` menjalankan server lokal di `127.0.0.1`; CLI adalah thin client yang mengirim command ke server lewat HTTP localhost.
3. **Monorepo Bun.** Workspace menggunakan Bun workspaces. Package utama: `apps/cli`, `apps/server`, `apps/runner`, `packages/contracts`, `packages/providers`.
4. **SQLite + Prisma.** Database default `~/.crispy-factory/crispy.db`.
5. **Provider awal hanya dua:** Antigravity (`agy acp`) dan OMP / Oh My Pi (`omp acp`), keduanya lewat Agent Client Protocol (ACP) over stdio.
6. **Output kerja selalu di GitHub.** Project boleh berasal dari folder lokal atau di-clone dari GitHub, tetapi wajib punya remote GitHub. Tidak ada mode "selesai di local branch saja" pada MVP.
7. **Default berhenti di PR.** `autoMerge` default `false`. Factory membuat perubahan, reviewer menilai **sebelum PR dibuat**, lalu server membuat PR. Manusia merge sendiri di GitHub. `autoMerge=true` adalah override opsional per project atau per item.
8. **Reviewer independen adalah bagian MVP.** Reviewer adalah session agent terpisah dari builder. Jika hanya satu provider tersedia, reviewer tetap session terpisah pada provider yang sama.
9. **Review sebelum PR.** Builder tidak pernah membuat PR. Builder menyelesaikan pekerjaan → server snapshot commit → reviewer. Jika reviewer `pass`, server push branch dan membuat/memperbarui PR. Jika reviewer `request_changes`, pekerjaan dikembalikan ke builder.
10. **Tidak ada auto evidence pada versi ini.** Setelah builder selesai, factory hanya melakukan snapshot commit. Reviewer membaca diff Git langsung. Tidak ada manifest evidence, direktori evidence, `evidenceJson`, command test/evidence, atau tool evidence dari builder. Test dijalankan builder sendiri bila perlu dan/atau CI setelah PR.
11. **Validasi memakai Valibot.** Semua schema di `packages/contracts` memakai `valibot`; jangan gunakan Zod.
12. **CLI wajib punya `help` dan `version`.** Root command, semua subcommand, dan `--help` harus berfungsi agar operator manusia maupun AI agent bisa menemukan cara pemakaian tanpa membaca source.
13. **Tidak ada dark factory/scout, spec approval gate, lessons/memory, atau post-merge auto-revert pada MVP.** Semua itu masuk daftar future extensions.
14. **Semua perubahan state dilakukan server.** Agent tidak pernah menulis database. Agent hanya memanggil MCP tools; server yang memvalidasi, menyimpan state, dan menentukan langkah berikutnya.

---

## 1. Tujuan dan non-tujuan

### 1.1 Tujuan MVP

- User bisa mendaftarkan project dari folder lokal atau clone repo GitHub lewat CLI.
- User bisa membuat item pekerjaan lewat CLI dan item langsung masuk antrean factory.
- Factory bisa menjalankan pipeline `bug`, `feature`, dan `docs`:
  - bug: reproduce → fix;
  - feature: analyze/spec → implement;
  - docs: implement langsung.
- Builder bekerja di git worktree dan branch sendiri.
- Setelah builder selesai, runner melakukan snapshot commit; reviewer langsung memeriksa commit tersebut. Tidak ada command project yang dijalankan factory.
- Reviewer independen menilai commit builder **sebelum PR dibuat**.
- Jika reviewer `pass`, server push branch dan membuat atau memperbarui PR. Jika tidak pass, pekerjaan dikembalikan ke builder.
- Server mengevaluasi merge checks setelah PR ada: review tersimpan, CI, protected paths, mergeability.
- Jika semua check lulus:
  - `autoMerge=false`: item berhenti di `ready`, manusia merge di GitHub;
  - `autoMerge=true`: server melakukan squash merge dengan pin ke head commit.
- Pengaturan bisa dioverride per project dan sebagian per item.
- Semua aktivitas bisa dilihat dan dikendalikan lewat CLI: status, daftar item, detail item, log, retry, cancel, cleanup.
- CLI menyediakan `help` dan `version` untuk root command dan semua subcommand.
- Validasi input dan state memakai Valibot.
- Server dan runner bisa restart tanpa merusak database. Session yang sedang berjalan saat restart tidak dijamin dilanjutkan; lihat bagian recovery.

### 1.2 Non-tujuan MVP

- Tidak ada web dashboard, TUI kompleks, atau aplikasi desktop.
- Tidak ada intake dari GitHub issue, label, komentar, atau PR review comment.
- Tidak ada multi-user, organisasi, role, atau sistem trust author.
- Tidak ada dark factory, scout, area reviewer, atau pembuatan issue otomatis.
- Tidak ada spec approval oleh manusia sebelum implementasi.
- Tidak ada lessons/memory lintas item.
- Tidak ada pemilihan model per provider; provider memakai konfigurasi default masing-masing.
- Tidak ada remote runner, Docker sandbox, atau cloud Box.
- Tidak ada budget token/biaya, billing, atau usage ledger.
- Tidak ada post-merge watch CI dan auto-revert.
- Tidak ada dukungan PR dari fork.
- Tidak ada browser automation, screenshot otomatis, atau eksekusi command project oleh factory. Builder boleh menjalankan test sendiri; test yang memblokir merge adalah CI GitHub.
- Tidak ada auto evidence (manifest, direktori evidence, atau artefak evidence) pada MVP.
- Tidak ada edit body item setelah dibuat (kecuali fitur tambahan di luar MVP).

---

## 2. Glosarium

- **Project** — satu repository GitHub yang terdaftar. Bisa berasal dari folder lokal yang sudah di-clone atau hasil clone server.
- **Item** — satu unit pekerjaan yang dibuat lewat CLI.
- **Builder** — session agent yang mengerjakan item: reproduce/analyze, menulis kode, dan menyerahkan hasil untuk direview. Builder tidak membuat PR.
- **Reviewer** — session agent terpisah yang mereview commit builder, sebelum PR dibuat, lalu memberi verdict `pass` atau `request_changes`.
- **Session** — satu proses ACP agent (satu provider) yang dijalankan runner untuk satu item dan satu role.
- **Runner** — proses terpisah dari server yang menjalankan ACP agent, git worktree, snapshot commit, push, dan operasi Git lain; tidak menjalankan command project.
- **Worktree** — checkout git terpisah untuk item; builder dan reviewer tidak memakai working tree utama project.
- **Server** — pemilik state, database, loop, GitHub CLI, dan MCP tools.
- **MCP tools** — tools yang dipanggil agent untuk melaporkan hasil atau meminta aksi server.
- **Merge checks** — kumpulan pemeriksaan yang harus lulus sebelum item menjadi `ready` atau di-auto-merge.
- **Tick** — satu putaran logika factory di server.

---

## 3. Arsitektur sistem

### 3.1 Diagram proses

```text
┌──────────────────────────────┐
│ CLI: crispy                  │
│ thin client, HTTP localhost  │
└──────────────┬───────────────┘
               │ HTTP 127.0.0.1:4317
               ▼
┌─────────────────────────────────────────────────────────────┐
│ SERVER (apps/server)                                        │
│                                                             │
│  - HTTP API untuk CLI                                       │
│  - MCP Streamable HTTP endpoint /mcp                        │
│  - SQLite + Prisma                                          │
│  - Factory loop (tick, state machine, scheduler)            │
│  - Snapshot commit, publish PR setelah review pass          │
│  - GitHub adapter: semua perintah lewat `gh` CLI            │
│  - Mengelola runner child process lewat JSON-RPC stdio      │
└──────────────┬──────────────────────────────────────────────┘
               │ JSON-RPC 2.0 over stdio / NDJSON
               ▼
┌─────────────────────────────────────────────────────────────┐
│ RUNNER (apps/runner)                                        │
│                                                             │
│  - Git operations: inspect, worktree add/remove,            │
│    snapshot, push, fetch                                    │
│  - Snapshot commit; tidak jalankan command                  │
│  - Men-spawn provider ACP: `agy acp` atau `omp acp`         │
│  - Menjaga proses ACP per session                           │
│  - Meneruskan event ACP ke server                           │
│  - Auto-answer ACP permission requests                      │
└──────────────┬──────────────────────────────────────────────┘
               │ ACP JSON-RPC over stdio (NDJSON)
               ▼
┌──────────────────────┐        ┌──────────────────────┐
│ Antigravity: agy acp │        │ OMP: omp acp         │
└──────────────────────┘        └──────────────────────┘
```

Agent di dalam provider memanggil MCP tools ke server melalui HTTP localhost dengan bearer token per session:

```text
ACP agent (di dalam runner)
   │ MCP over HTTP http://127.0.0.1:4317/mcp
   ▼
Server MCP endpoint
   ▼
Tool handler -> Factory service -> SQLite / `gh`
```

### 3.2 Tanggung jawab server

Server adalah satu-satunya pemilik state:

- Membuka dan memigrasi database SQLite lewat Prisma.
- Menyimpan project, item, session, event, settings.
- Menjalankan tick factory secara berkala dan setelah event penting.
- Menentukan transisi state item.
- Mengatur slot provider, `maxConcurrentSessions`, `maxActiveItems`, dan prioritas pekerjaan.
- Mengatur override settings: global → project → item.
- Menyediakan MCP tools untuk builder/reviewer dengan token per session.
- Mengorkestrasi snapshot commit lewat runner.
- Menangani semua operasi GitHub lewat `gh` CLI: clone, repo info, PR create/update setelah review pass, PR view, checks, merge.
- Membuat dan memperbarui PR secara otomatis setelah reviewer `pass`.
- Men-spawn runner sebagai child process dan berkomunikasi dengan JSON-RPC 2.0.
- Menyimpan event session dan event item untuk audit/debug.
- Melakukan recovery setelah restart.

Server **tidak boleh**:

- Men-spawn langsung proses provider ACP (`agy`/`omp`).
- Menjalankan agent di working tree utama project.
- Menulis token GitHub ke database atau log.
- Mempercayai input tool dari agent tanpa validasi role, stage, dan schema.

### 3.3 Tanggung jawab runner

Runner adalah eksekutor lokal:

- Menerima request dari server lewat stdin JSON-RPC.
- Melakukan operasi git yang menyentuh filesystem:
  - inspect repo lokal,
  - fetch,
  - worktree add/remove,
  - snapshot commit,
  - push,
  - prune worktree.
- Melakukan snapshot commit dan melaporkan jumlah file berubah untuk mendeteksi `no_changes`; tidak menjalankan command project.
- Men-spawn proses `agy acp` atau `omp acp` untuk setiap session.
- Menyelesaikan handshake ACP: `initialize`, `session/new`.
- Mengirim prompt ACP dengan `session/prompt`.
- Menangani `session/request_permission` dari agent secara otomatis.
- Meneruskan `session/update` dan hasil akhir turn ke server.
- Menutup proses ACP saat session selesai/dibatalkan.
- Melaporkan provider mana yang executable-nya tersedia.

Runner **tidak boleh**:

- Mengakses database SQLite.
- Menentukan stage item atau merge.
- Memanggil GitHub API/`gh`.
- Menyimpan state permanen bisnis; state permanen hanya di server.

### 3.4 Tanggung jawab CLI

CLI adalah thin client:

- Menemukan server dari `~/.crispy-factory/server.json`.
- Mengirim HTTP request ke server dengan bearer token.
- Menampilkan hasil dalam format manusia atau `--json`.
- Menyediakan `--help`/`help` dan `--version`/`version` untuk root dan semua subcommand.
- Tidak membuka database SQLite.
- Tidak men-spawn agent.
- Tidak menjalankan git worktree.

### 3.5 Tanggung jawab provider

`packages/providers` menyediakan:

- `acp`: implementasi generik ACP client over stdio, plus event normalization.
- `antigravity`: konfigurasi provider untuk `agy acp`.
- `omp`: konfigurasi provider untuk `omp acp`.

Provider hanya menjalankan agent; tidak mengetahui item, stage, check, atau merge.

---

## 4. Struktur monorepo

```text
crispy-factory/
├── package.json                     # Bun workspaces
├── tsconfig.base.json
├── README.md
├── .gitignore
├── apps/
│   ├── cli/
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts             # entrypoint `crispy`
│   │       ├── client.ts            # HTTP client ke server
│   │       └── commands/            # per command
│   ├── runner/
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts             # entrypoint runner (stdio JSON-RPC)
│   │       ├── jsonrpc.ts           # JSON-RPC 2.0 / NDJSON
│   │       ├── git.ts               # inspect/worktree/snapshot/push
│   │       └── session-host.ts      # host proses ACP per session
│   └── server/
│       ├── package.json
│       ├── prisma/
│       │   ├── schema.prisma
│       │   └── migrations/
│       └── src/
│           ├── index.ts             # entrypoint `crispy serve`
│           ├── config.ts            # CRISPY_HOME, port, data dirs
│           ├── api/                 # HTTP API untuk CLI
│           ├── db/                  # PrismaClient, repositories
│           ├── factory/             # loop, state machine, prompts, checks
│           ├── github/              # wrapper `gh` CLI
│           ├── mcp/
│           │   ├── server.ts        # endpoint /mcp
│           │   ├── auth.ts          # token per session
│           │   └── tools/
│           │       └── factory.ts   # builder/reviewer tools
│           ├── prompts/             # prompt templates
│           └── runner/              # runner client + child lifecycle
├── packages/
│   ├── contracts/
│   │   ├── package.json
│   │   └── src/
│   │       ├── settings.ts
│   │       ├── item.ts
│   │       ├── session.ts
│   │       ├── runner-protocol.ts
│   │       ├── mcp-tools.ts
│   │       └── index.ts
│   └── providers/
│       ├── package.json
│       ├── acp/
│       │   ├── client.ts            # ACP JSON-RPC over stdio
│       │   └── types.ts
│       ├── antigravity/
│       │   └── index.ts
│       └── omp/
│           └── index.ts
└── docs/
    └── SPEC.md                      # file ini
```

### 4.1 Aturan dependency

- `packages/contracts` hanya bergantung pada `valibot`.
- `packages/providers` tidak bergantung pada server, database, atau CLI.
- `apps/runner` boleh bergantung pada `contracts` dan `providers`.
- `apps/server` boleh bergantung pada `contracts`; ia tidak boleh mengimpor kode runtime runner secara langsung. Komunikasi lewat JSON-RPC.
- `apps/cli` hanya bergantung pada `contracts` (tipe) dan HTTP client. Tidak mengimpor Prisma atau service server.
- Tidak boleh ada dependency melingkar.

### 4.2 Stack yang dipakai

- Runtime dan package manager: **Bun**.
- Bahasa: **TypeScript strict**.
- Database: **SQLite**.
- ORM: **Prisma**. Schema di `apps/server/prisma/schema.prisma`.
- Validasi: **Valibot** (`valibot`, bukan Zod) di `packages/contracts`.
- HTTP server: **Hono** di atas `Bun.serve`.
- MCP server: **@modelcontextprotocol/sdk** (Streamable HTTP) di `127.0.0.1:<port>/mcp`.
- CLI parser: **commander**.
- Test: **bun test**.

---

## 5. Data dan persistence

### 5.1 Data directory

Default: `~/.crispy-factory`. Bisa dioverride dengan environment `CRISPY_HOME`.

```text
~/.crispy-factory/
├── crispy.db                        # SQLite
├── server.json                      # { "url": "...", "token": "..." } mode 0600
├── projects/
│   └── <project-slug>/              # clone repo GitHub (project kind=github)
├── worktrees/
│   └── <project-slug>/
│       └── <item-id>/
│           ├── builder/             # worktree builder
│           └── review-<n>/          # worktree reviewer (sementara)
└── logs/                            # opsional; log file server/runner
```

Aturan:

- `server.json` ditulis saat `crispy serve` start dan dihapus saat shutdown normal.
- Token server dibuat acak minimal 32 byte; jangan pernah mencetak token ke log.
- `CRISPY_HOME` dipakai juga oleh test agar tidak menyentuh data user.
- Saat `crispy serve` start, server membuat direktori yang diperlukan dan menjalankan migrasi Prisma.

### 5.2 Prisma schema

Field JSON disimpan sebagai `String` berisi JSON dan divalidasi dengan Valibot saat dibaca. Ini menghindari ketergantungan pada perilaku tipe JSON SQLite dan membuat format eksplisit.

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}

model Project {
  id            String   @id @default(uuid())
  slug          String   @unique
  name          String
  kind          String   // "local" | "github"
  repoPath      String
  remoteUrl     String
  githubOwner   String
  githubRepo    String
  defaultBranch String
  settingsJson  String   @default("{}") // partial FactorySettings
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt

  items         Item[]
  sessions      Session[]
}

model Item {
  id                 String    @id @default(uuid())
  projectId          String
  project            Project   @relation(fields: [projectId], references: [id])
  title              String
  body               String
  type               String?   // "bug" | "feature" | "docs"
  stage              String    @default("queued")
  classificationJson String?
  settingsJson       String    @default("{}") // partial item overrides
  branchName         String?
  headSha            String?   // head commit builder terbaru yang direview
  prNumber           Int?
  prUrl              String?
  prHeadSha          String?   // head commit yang sudah ada di PR
  baseBranch         String?
  specText           String?
  acceptanceJson     String    @default("[]")
  reproductionJson   String?
  builderSummary     String?
  builderFeedback    String?   // feedback untuk revisi builder berikutnya
  reviewJson         String?
  checksJson         String    @default("[]")
  revisionRounds     Int       @default(0)
  mergeFailures      Int       @default(0)
  attempts           Int       @default(0)
  nudges             Int       @default(0)
  resumeAction       String?   // "build" | "review" | "merge" saat blocked
  reasonCode         String?
  reason             String?
  note               String?
  mergeSha           String?
  createdAt          DateTime  @default(now())
  updatedAt          DateTime  @updatedAt
  startedAt          DateTime?
  mergedAt           DateTime?
  finishedAt         DateTime?

  sessions           Session[]
  events             ItemEvent[]

  @@index([projectId, stage])
}

model Session {
  id           String    @id @default(uuid())
  projectId    String
  project      Project   @relation(fields: [projectId], references: [id])
  itemId       String?
  item         Item?     @relation(fields: [itemId], references: [id])
  role         String    // "builder" | "reviewer"
  provider     String    // "antigravity" | "omp"
  status       String    // "starting" | "busy" | "idle" | "failed" | "closed"
  acpSessionId String?
  worktreePath String?
  branchName   String?
  headSha      String?
  lastError    String?
  startedAt    DateTime  @default(now())
  lastEventAt  DateTime?
  endedAt      DateTime?

  events       SessionEvent[]

  @@index([itemId, role])
  @@index([projectId, status])
}

model SessionEvent {
  id         String   @id @default(uuid())
  sessionId  String
  session    Session  @relation(fields: [sessionId], references: [id])
  seq        Int
  type       String
  payloadJson String
  createdAt  DateTime @default(now())

  @@unique([sessionId, seq])
}

model ItemEvent {
  id          String   @id @default(uuid())
  itemId      String
  item        Item     @relation(fields: [itemId], references: [id])
  seq         Int
  type        String
  message     String
  payloadJson String?
  createdAt   DateTime @default(now())

  @@unique([itemId, seq])
}

model Setting {
  key       String   @id
  valueJson String
  updatedAt DateTime @updatedAt
}
```

Catatan implementasi:

- `SessionEvent.payloadJson` menyimpan event ACP yang sudah dinormalisasi; jangan menyimpan token atau header Authorization.
- `Item.headSha` = commit builder terakhir yang sedang/selesai direview.
- `Item.prHeadSha` = commit yang benar-benar sudah di-push ke PR; bisa tertinggal dari `headSha` selama review sebelum publish.
- `Item.builderFeedback` menyimpan feedback terakhir untuk builder (reviewer findings / failed checks). Diisi saat `returnToBuilder`, dibersihkan saat snapshot head baru atau saat item keluar dari alur revisi.
- `ItemEvent` dipakai untuk timeline `crispy item logs`.
- Semua operasi yang mengubah item + session + event harus satu transaksi Prisma.
- Jumlah item per project bisa besar; index `[projectId, stage]` wajib ada.
- Jangan menyimpan body issue/PR yang sangat besar tanpa batas. Body item dibatasi 60.000 karakter di CLI/API.

### 5.3 Concurrency

- Hanya ada satu proses server. Gunakan **satu async mutex global** untuk semua operasi yang mengubah state item/session/loop.
- Tick tidak boleh berjalan tumpang tindih. Jika tick diminta saat tick lain berjalan, set flag `tickAgain = true`.
- Semua perubahan database harus lewat repository/service, bukan langsung dari handler MCP atau API.
- Operasi panjang (`gh`, `runner`) tidak boleh memegang mutex terlalu lama. Lakukan validasi + ambil snapshot, lepaskan mutex untuk IO, lalu masuk mutex lagi untuk commit state. Untuk kesederhanaan, boleh menahan mutex selama panggilan pendek; jangan menahan selama menunggu turn agent (turn agent harus async dan tidak ditunggu di tick).
- SQLite: set WAL mode dan `busy_timeout` (misalnya 5 detik).

### 5.4 Recovery setelah restart

Saat `crispy serve` start:

1. Semua session dengan status `starting`, `busy`, atau `idle` dari proses sebelumnya ditandai `failed` dengan `lastError = "server restarted"`.
2. Item yang sedang `building`:
   - ubah ke `blocked`, `reasonCode = "session_interrupted"`, `resumeAction = "build"`, `finishedAt = null`;
   - worktree builder dipertahankan.
3. Item yang `reviewing`:
   - jangan langsung di-block;
   - hapus/abaikan session reviewer lama;
   - bila reviewer belum memberi verdict untuk `headSha`, tick memulai reviewer baru (kecuali `requireReviewer=false`);
   - bila `reviewJson` untuk `headSha` ber-verdict `request_changes` tetapi item masih `reviewing`, tick menjalankan `returnToBuilder` (idempoten; jangan menambah `revisionRounds` dua kali);
   - bila review sudah `pass` untuk `headSha` (atau `requireReviewer=false`) dan PR belum ada atau belum di head itu, tick melanjutkan push + pembuatan/pembaruan PR;
   - bila PR sudah ada pada `headSha`, tick melanjutkan polling checks.
4. Item `ready` tetap `ready`; tick berikutnya memeriksa PR dan melanjutkan merge jika `autoMerge=true`.
5. Worktree reviewer (`review-*`) boleh dihapus saat startup atau saat dibutuhkan; worktree builder dipertahankan.
6. Session failed tetap disimpan untuk audit; session ID lama tidak dipakai ulang.

---

## 6. Settings dan override

### 6.1 FactorySettings

Semua setting divalidasi Valibot. Default dan batasnya:

| Key | Default | Tipe | Keterangan |
|---|---:|---|---|
| `builderProvider` | `"auto"` | `"auto" \| "antigravity" \| "omp"` | Provider untuk builder. |
| `reviewerProvider` | `"auto"` | `"auto" \| "antigravity" \| "omp"` | Provider untuk reviewer. |
| `requireReviewer` | `true` | boolean | Jalankan reviewer independen sebelum PR. |
| `autoMerge` | `false` | boolean | Server merge otomatis setelah semua check lulus. |
| `requireCi` | `true` | boolean | Wajib ada check CI yang lulus; lihat aturan CI di bawah. |
| `maxConcurrentSessions` | `2` | integer ≥ 1 | Maksimum turn agent aktif per project. |
| `maxActiveItems` | `2` | integer ≥ 1 | Maksimum item `building` + `reviewing` per project. |
| `maxRevisionRounds` | `3` | integer ≥ 0 | Maksimum siklus revisi builder sebelum blocked. |
| `sessionTimeoutMinutes` | `60` | integer ≥ 1 | Batas satu turn agent sebelum dibatalkan. |
| `ciGraceMinutes` | `10` | integer ≥ 1 | Waktu tunggu check CI muncul di PR head. |
| `protectedPaths` | `[]` | string[] | Glob path yang tidak boleh di-auto-merge. |

Catatan penting:

- Tidak ada command project yang dijalankan server/runner. Test dijalankan builder sendiri dan/atau CI GitHub.
- `protectedPaths` juga hanya global/project.
- `requireCi` hanya mengatur kasus **tidak ada check sama sekali** setelah `ciGraceMinutes`.
  - Jika runtime PR melaporkan check, hasil check selalu menjadi gate, walaupun `requireCi=false`.
  - Jika tidak ada check:
    - `requireCi=true` → item blocked `ci_not_reported`;
    - `requireCi=false` → check CI dianggap `skipped`.
- `autoMerge=true` tidak pernah mengabaikan `protectedPaths`, review, atau CI yang gagal.
- `mergeMethod` pada MVP selalu **squash merge**. Jangan tambahkan setting merge method dulu.

### 6.2 Precedence

```text
GLOBAL (Setting key "factory.settings")
   > PROJECT (Project.settingsJson)
       > ITEM (Item.settingsJson)
```

- Resolve dengan deep merge per key.
- Nilai `null` pada override berarti "hapus override ini" (kembali ke parent).
- Validasi hasil resolve penuh sebelum dipakai.
- Item tidak boleh mengubah nilai di luar daftar `ITEM_OVERRIDABLE_KEYS`.

### 6.3 Item overrides yang diizinkan

```ts
const ITEM_OVERRIDABLE_KEYS = [
  "builderProvider",
  "reviewerProvider",
  "requireReviewer",
  "autoMerge",
  "requireCi",
  "maxRevisionRounds",
  "sessionTimeoutMinutes",
  "ciGraceMinutes",
] as const;
```

Alasan: `protectedPaths`, `maxConcurrentSessions`, dan `maxActiveItems` adalah batas keselamatan/resource level project dan tidak boleh dilonggarkan oleh item.

### 6.4 Perintah setting

```sh
# global
crispy settings get
crispy settings set maxConcurrentSessions=2 requireCi=true
crispy settings unset autoMerge

# project
crispy project set <slug> autoMerge=true requireReviewer=true
crispy project set <slug> protectedPaths='[".github/workflows/**","prisma/migrations/**"]'
crispy project unset <slug> autoMerge
```

Aturan parsing `key=value`:

- `true`/`false` → boolean;
- angka valid → number;
- JSON valid (diawali `{` atau `[`) → diparse sebagai JSON;
- selain itu → string.
- Key yang tidak dikenal harus menghasilkan error validasi; jangan diam-diam diabaikan.

---

## 7. CLI

### 7.1 Daftar command MVP

```text
crispy --version | --help | help [command]
crispy version [--json]
crispy serve [--port <port>]
crispy status [--json]
crispy doctor [--json]
crispy tick [--project <slug>]

crispy settings get [--json]
crispy settings set <key=value>...
crispy settings unset <key>...

crispy project add --github <owner/repo> [--slug <slug>] [--name <name>]
crispy project add --local <path> [--slug <slug>] [--name <name>]
crispy project list [--json]
crispy project show <slug> [--json]
crispy project set <slug> <key=value>...
crispy project unset <slug> <key>...
crispy project remove <slug>

crispy item add --project <slug> --title <text> [--body <text> | --body-file <path|->] [--type bug|feature|docs] [--set <key=value>]...
crispy item list [--project <slug>] [--stage <stage>] [--json]
crispy item show <id> [--json]
crispy item logs <id> [--follow]
crispy item retry <id>
crispy item cancel <id>
crispy item cleanup <id>
```

### 7.1.1 Wajib: `help` dan `version`

Kedua fitur ini **wajib** untuk operator manusia maupun AI agent:

- `crispy --help`, `crispy help`, dan `crispy help <command>` harus berfungsi.
- Setiap command dan subcommand harus mendukung `--help`; outputnya memuat deskripsi, argumen/opsi, contoh pemakaian, dan catatan exit code bila relevan.
- `crispy --version`, `crispy -v`, dan `crispy version` harus berfungsi.
- `crispy version --json` mengembalikan:
  ```json
  { "name": "crispy-factory", "version": "0.1.0", "runtime": "bun <versi>" }
  ```
- Versi diambil dari `package.json` CLI/root; jangan hardcode duplikat yang tidak sinkron.
- `crispy help <command>` untuk command yang tidak ada → exit code 2 dan daftar command yang tersedia.
- `crispy` tanpa argumen menampilkan help root dan exit code 2 (bukan crash).
- Help harus tersedia walaupun server sedang tidak berjalan; jangan membutuhkan HTTP untuk `help`/`version`.

### 7.2 `crispy serve`

- Foreground process. Start HTTP server di `127.0.0.1` (default port 4317; bisa `--port`).
- Menulis `server.json` berisi `url` dan token acak.
- Menjalankan migrasi Prisma.
- Men-spawn runner child process.
- Menjalankan tick timer.
- Saat SIGINT/SIGTERM: hentikan tick, matikan runner child, hapus `server.json`, tutup server.
- Jika `server.json` masih ada tapi health check gagal, anggap stale dan overwrite saat server baru start.

### 7.3 `crispy project add`

**Dari GitHub:**

```sh
crispy project add --github owner/repo --slug my-repo
```

- Slug default = nama repo dalam lowercase kebab-case.
- Server clone repo ke `$CRISPY_HOME/projects/<slug>` memakai `gh repo clone`.
- Server membaca metadata repo lewat `gh repo view`.
- Gagal jika folder tujuan sudah ada atau slug sudah dipakai.
- Gagal jika `gh` tidak login.
- Simpan `kind = "github"`, `remoteUrl`, `githubOwner`, `githubRepo`, `defaultBranch`.

**Dari folder lokal:**

```sh
crispy project add --local /path/to/repo --slug my-repo
```

- Path harus ada dan merupakan git repository.
- Runner melakukan inspect: ambil `origin` remote URL.
- Remote wajib GitHub (HTTPS atau SSH). Jika tidak ada atau bukan GitHub → error `no_github_remote` dan project tidak dibuat.
- Server menanyakan default branch ke `gh repo view` atau git; simpan path absolut dan metadata.
- Jangan menyalin folder lokal.

### 7.4 `crispy item add`

- `--title` wajib, 1–200 karakter.
- `--body` atau `--body-file`; `--body-file -` membaca stdin. Body maksimal 60.000 karakter.
- `--type` opsional; jika ada, klasifikasi dianggap dari user dan item langsung `backlog`; jika tidak, item masuk `queued` untuk diklasifikasi heuristic oleh tick.
- `--set key=value` boleh diulang untuk override yang diizinkan.
- Setelah membuat item, server memanggil `scheduleTick()` agar item segera diproses.
- Output manusia: ID, stage, project, type (jika ada). Dengan `--json`: objek item.
- Item tidak boleh dibuat untuk project yang tidak ada.

### 7.5 `crispy item retry`

- Hanya untuk item `blocked`; item `merged`, `rejected`, `cancelled`, `queued`, `backlog`, `building`, `reviewing`, `ready` ditolak dengan error `item_not_retryable`.
- Reset: `reason`, `reasonCode`, `finishedAt`, `nudges`, `revisionRounds`, `mergeFailures`, `attempts++`.
- `resumeAction` menentukan stage baru:
  - `"build"` → `backlog` (builder session akan dimulai/dilanjutkan dengan konteks retry);
  - `"review"` → `reviewing` (reviewer/check baru untuk `headSha`);
  - `"merge"` → `ready` (coba merge lagi).
- `resumeAction` tidak boleh hilang; jika null, default `"build"`.
- PR dan worktree yang ada dipertahankan; item retry tidak membuat PR baru kalau PR lama masih open. Branch hanya di-push setelah reviewer `pass`.

### 7.6 `crispy item cancel`

- Menolak item terminal.
- Menghentikan session aktif untuk item (builder dan/atau reviewer).
- Set stage `cancelled`, `finishedAt = now`, `reasonCode = "cancelled_by_user"`.
- PR yang sudah ada dibiarkan terbuka; worktree tidak dihapus otomatis.
- Review session worktree boleh dihapus.

### 7.7 `crispy item cleanup`

- Menghapus worktree builder dan reviewer item jika ada.
- Menjalankan `git worktree prune`.
- Tidak menghapus branch lokal/remote dan tidak menghapus PR.
- Boleh dipanggil untuk item terminal atau blocked. Untuk item aktif, tolak dengan error `item_active`.

### 7.8 `crispy item show` dan `crispy item logs`

`item show` minimal menampilkan:

- ID, title, type, stage, reason/reasonCode, note;
- project, branch, `headSha`, dan `prHeadSha`;
- PR number/url jika ada;
- spec/acceptance criteria untuk feature;
- review terakhir (verdict, headSha, summary);
- checks terakhir;
- session aktif/terakhir (role, provider, status);
- jumlah revision round;
- `resumeAction` jika blocked.

`item logs` menampilkan `ItemEvent` berurutan. `--follow` polling event baru setiap 1 detik sampai item terminal. Jangan menampilkan token atau header authorization.

### 7.9 Output dan exit code

- Default output manusia: tabel/list ringkas, mudah dibaca.
- `--json`: JSON valid di stdout; jangan campur dengan log.
- Log diagnostik ke stderr.
- Exit code:
  - `0` sukses;
  - `1` error umum;
  - `2` validasi/usage;
  - `3` server tidak bisa dihubungi;
  - `4` resource tidak ditemukan;
  - `5` state conflict / operasi tidak diizinkan.

### 7.10 Server discovery

- CLI membaca `$CRISPY_HOME/server.json`.
- Jika file tidak ada: pesan "Server is not running. Start it with `crispy serve`." exit 3.
- Semua request CLI memakai `Authorization: Bearer <server token>`.
- `GET /health` boleh tanpa auth untuk pengecekan hidup, tetapi tidak boleh membocorkan data.

---

## 8. HTTP API server

Semua endpoint di bawah `/api` membutuhkan bearer token server. Body dan response divalidasi Valibot.

### 8.1 Status

- `GET /health` → `{ ok: true }`
- `GET /api/status` →
  ```json
  {
    "server": { "url": "http://127.0.0.1:4317" },
    "tick": { "lastAt": "...", "lastError": null },
    "runner": { "ok": true, "providers": ["antigravity", "omp"] },
    "projects": [
      { "slug": "selfscape", "activeItems": 1, "queued": 0, "blocked": 1 }
    ]
  }
  ```

### 8.2 Settings

- `GET /api/settings` → nilai global + defaults ter-resolve.
- `PATCH /api/settings` body `{ "set"?: {...}, "unset"?: ["key", ...] }`.

### 8.3 Projects

- `POST /api/projects` body:
  ```json
  { "kind": "github", "repo": "owner/repo", "slug": "optional", "name": "optional" }
  ```
  atau
  ```json
  { "kind": "local", "path": "/abs/path", "slug": "optional", "name": "optional" }
  ```
- `GET /api/projects`
- `GET /api/projects/:slug`
- `PATCH /api/projects/:slug/settings` body `{ "set"?: {...}, "unset"?: ["key"] }`.
- `DELETE /api/projects/:slug` → unregister. Tolak jika ada item aktif (`building`, `reviewing`, `queued`, `backlog`, `ready`). Jangan menghapus folder repo atau data item.

### 8.4 Items

- `POST /api/projects/:slug/items` body:
  ```json
  {
    "title": "string",
    "body": "string",
    "type": "bug | feature | docs (opsional)",
    "settings": { "autoMerge": false, "reviewerProvider": "omp" }
  }
  ```
- `GET /api/items/:id`
- `GET /api/items/:id/events?after=<seq>`
- `POST /api/items/:id/retry`
- `POST /api/items/:id/cancel`
- `POST /api/items/:id/cleanup`
- `GET /api/projects/:slug/items?stage=&limit=`

Semua endpoint item mengembalikan bentuk `Item` yang konsisten (boleh ditambah `projectSlug` dan field turunan).

### 8.5 Tick manual

- `POST /api/tick` body opsional `{ "project": "slug" }` → menjalankan tick sekarang dan menunggu selesai (timeout 30 detik).
- Berguna untuk debugging dan test. Jangan diandalkan untuk alur normal.

---

## 9. Runner protocol

### 9.1 Lifecycle

- Server men-spawn runner child process saat `serve` start: `bun <path-to-runner-entry>`.
- Runner berkomunikasi lewat stdin/stdout dengan **JSON-RPC 2.0, satu objek JSON per baris (NDJSON)**.
- stdout khusus protocol; log runner ke stderr.
- Server dan runner saling mengirim request/response dan notification.
- Jika runner mati: server menandai runner unhealthy, semua session aktif `failed`, item `building` → blocked `session_interrupted`, item `reviewing` tetap dan reviewer baru bisa dimulai setelah runner healthy. Server mencoba restart runner dengan backoff (1s, 5s, 15s).
- Saat server shutdown, kirim SIGTERM ke runner, tunggu 2 detik, lalu SIGKILL.

### 9.2 Method JSON-RPC

Server → runner request:

```text
providers.list
  params: {}
  result: { providers: [{ id, command, installed }] }

project.inspect
  params: { path }
  result: { isGit, remoteUrl, defaultBranch? }

worktree.ensure
  params: {
    repoPath,
    worktreePath,
    mode: "new" | "existing" | "detached",
    branch?: string,
    baseRef?: string,       // contoh: "origin/main"
    commit?: string,        // untuk detached
    fetch?: boolean
  }
  result: { worktreePath, branch, headSha }

worktree.remove
  params: { repoPath, worktreePath, force: true }
  result: { removed: true }

git.snapshot
  params: {
    worktreePath,
    baseBranch,             // contoh: "main"; runner fetch origin lalu hitung merge-base
    commitMessage
  }
  result: {
    headSha, committed: boolean, baseSha,
    changedFiles: number
  }

git.push
  params: { worktreePath, branch, headSha }
  result: { pushed: true, headSha }

git.fetch
  params: { repoPath, remote?: string, ref?: string }
  result: { ok: true }

session.start
  params: {
    sessionId,
    provider: "antigravity" | "omp",
    cwd,
    mcpServers: [...]
  }
  result: { acpSessionId }

session.prompt
  params: { sessionId, text }
  result: { accepted: true }   // SEGERA; turn selesai lewat notification

session.cancel
  params: { sessionId }
  result: { ok: true }

session.stop
  params: { sessionId }
  result: { ok: true }
```

Runner → server notification:

```text
session.update
  params: { sessionId, update: <ACP session/update payload yang sudah dinormalisasi> }

session.state
  params: { sessionId, status: "starting" | "busy" | "idle" | "failed" | "closed" }

session.turnEnd
  params: { sessionId, stopReason, error? }

runner.log
  params: { level, message }
```

Aturan penting:

- `session.prompt` harus mengembalikan `accepted` segera setelah prompt dikirim/diserahkan ke ACP, **bukan** setelah turn selesai. Turn selesai dikirim sebagai `session.turnEnd`.
- `session.state` juga harus dikirim saat status berubah.
- Semua event ACP harus diteruskan ke server; server menyimpannya sebagai `SessionEvent`. Jangan kirim token/rahasia.
- `worktree.ensure` harus idempotent: jika worktree sudah ada di path itu, kembalikan yang ada; jika branch ada tapi belum di-checkout, tambahkan worktree untuk branch itu; jika belum ada, buat branch baru dari `baseRef`.
- `git.snapshot` menjalankan `git add -A` lalu commit bila ada perubahan (pesan dari server), tanpa push. Ia fetch `origin/<baseBranch>`, menghitung `merge-base`, dan mengembalikan `headSha`, `baseSha`, serta jumlah file berubah terhadap base (`changedFiles`). Pada pemicu `crispy_finish(done)`, `changedFiles=0` dikembalikan server sebagai error `no_changes` ke builder dan item **tidak** pindah ke `reviewing`.
- `git.push` tidak pernah force-push. Ia memastikan `HEAD == headSha` dan push fast-forward ke `origin/<branch>`. Penolakan push dikembalikan sebagai error; server tidak boleh mengulang dengan force.
- Runner tidak menjalankan command project. `git.snapshot` hanya membuat commit dan melaporkan `changedFiles`. Runner tidak pernah memutuskan push/PR.
- Runner harus menyimpan mapping `sessionId` → proses ACP, worktree, dan status di memori. Runner tidak pernah memutuskan untuk push/PR; itu keputusan server setelah review `pass`.

### 9.3 ACP session dan permission

- Runner menjalankan proses ACP per session: `agy acp` untuk antigravity, `omp acp` untuk omp.
- Protokol: ACP JSON-RPC 2.0 over stdio, satu objek per baris. stdout agent hanya untuk protokol; stderr untuk log.
- Handshake:
  1. `initialize` dengan clientInfo `{ name: "crispy-factory", version }` dan capability minimal. Jangan advertise filesystem/terminal client capability pada MVP; biarkan agent memakai tools native-nya di cwd.
  2. `session/new` dengan `cwd` = worktree path dan `mcpServers` = konfigurasi MCP dari server.
- Prompt: `session/prompt` dengan content block text berisi prompt.
- `session/update` dari agent dicatat sebagai event; contoh tipe: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`.
- `session/request_permission`: runner menjawab otomatis dengan opsi allow pertama yang tersedia (`allow_once` atau `allow_always`). Catat request dan pilihan sebagai event. MVP mengasumsikan user mempercayai repo dan agent lokal.
- Turn selesai ketika respons `session/prompt` datang (`stopReason`) atau proses mati. Runner mengirim `session.turnEnd`.
- Cancel: kirim `session/cancel`; jika tidak berhenti dalam 2 detik, SIGTERM; 2 detik lagi, SIGKILL.
- Stop/close: hentikan proses; proses tidak perlu di-resume.
- Jika `initialize`/`session/new` gagal karena login/auth provider, runner mengembalikan error dengan pesan yang bisa ditampilkan; server mem-block item dengan `provider_unavailable`.

---

## 10. ACP providers

### 10.1 Generic ACP client

`packages/providers/acp` harus:

- Menyediakan kelas/utility untuk spawn proses ACP.
- Menulis request JSON-RPC ke stdin.
- Membaca stdout line-by-line, parse JSON, cocokkan id request, dan emit notification.
- Meneruskan stderr ke log runner.
- Menyediakan operasi: `initialize`, `newSession`, `prompt`, `cancel`, `close`.
- Menangani request dari agent (terutama `session/request_permission`) tanpa deadlock.
- Tidak mengimpor database atau server.

### 10.2 Antigravity

- Provider id: `antigravity`.
- Perintah default: `agy acp`.
- Args default: `["acp"]` setelah command `agy`.
- `cwd`: worktree session.
- Installed check: `Bun.which("agy") != null`.
- Jika user belum login, error dari provider diteruskan; `crispy doctor` menampilkan instruksi untuk login lewat CLI Antigravity.
- Jangan hardcode path user. Gunakan PATH; boleh ada env `CRISPY_ANTIGRAVITY_BIN` untuk override.

### 10.3 OMP

- Provider id: `omp`.
- Perintah default: `omp acp`.
- Args default: `["acp"]` setelah command `omp`.
- `cwd`: worktree session.
- Installed check: `Bun.which("omp") != null`.
- Jika belum login, tampilkan error yang jelas; doctor memberi tahu untuk menjalankan `omp` lalu `/login`.
- Boleh ada env `CRISPY_OMP_BIN` untuk override.

### 10.4 Provider selection

**Builder:**

- Resolve `builderProvider`.
- Jika `auto`:
  - pilih provider installed yang jumlah session `busy`-nya paling sedikit;
  - tie-break: `antigravity`, lalu `omp`.
- Jika eksplisit tetapi tidak installed/tidak tersedia:
  - coba provider installed lain;
  - simpan catatan fallback di `Item.note`;
  - jika tidak ada provider installed, item tetap `backlog` dengan note "waiting for provider".
- Jika `session.start` gagal dengan error provider:
  - jika pilihan `auto`, coba satu kali provider lain;
  - jika tetap gagal, block item `provider_unavailable` dengan `resumeAction` sesuai phase (`build` atau `review`).

**Reviewer:**

- Resolve `reviewerProvider`.
- Jika `auto`:
  - utamakan provider yang berbeda dari provider builder;
  - jika tidak tersedia, gunakan provider builder atau provider installed lain.
- Jika eksplisit tidak tersedia, fallback ke provider installed lain; catat note.
- Jika hanya satu provider installed, reviewer tetap session terpisah pada provider itu.

Tidak ada pemilihan model di MVP; model mengikuti konfigurasi default masing-masing provider.

### 10.5 MCP injection

- Server membuat MCP server URL `http://127.0.0.1:<port>/mcp` dan token session acak.
- Saat `session.start`, server mengirim konfigurasi MCP ke runner.
- Runner memasukkan konfigurasi itu ke `session/new` ACP sebagai MCP server HTTP dengan header `Authorization: Bearer <session-token>`.
- Jika provider menolak MCP HTTP, implementer boleh menambahkan fallback stdio bridge ke endpoint yang sama, tetapi endpoint server tetap `/mcp`.
- Token session hanya berlaku untuk session tersebut; server mencabutnya saat session `closed`/`failed`.

---

## 11. Domain model dan state machine

### 11.1 Work type

```ts
type WorkType = "bug" | "feature" | "docs";
```

### 11.2 Item stage

```ts
type ItemStage =
  | "queued"     // baru dibuat, belum ada type (menunggu klasifikasi heuristic)
  | "backlog"    // sudah punya type, siap dijadwalkan
  | "building"   // builder bekerja (initial atau revisi)
  | "reviewing"  // builder selesai; reviewer → PR → merge checks
  | "ready"      // semua check lulus; menunggu merge manusia atau auto merge
  | "merged"     // final
  | "blocked"    // butuh manusia; bisa di-retry sesuai resumeAction
  | "rejected"   // keputusan: tidak dikerjakan
  | "cancelled"; // final
```

Stage `blocked` menyimpan:

- `reasonCode`: kode stabil (lihat 11.4);
- `reason`: penjelasan manusia;
- `resumeAction`: `"build" | "review" | "merge"` untuk `crispy item retry`.

### 11.3 Transisi utama

| Dari | Ke | Pemicu |
|---|---|---|
| `queued` | `backlog` | Klasifikasi selesai; `type` terisi. |
| `backlog` | `building` | Slot tersedia dan `maxActiveItems` belum tercapai; builder session dimulai. |
| `building` | `reviewing` | `crispy_finish(done)` valid: runner snapshot commit berhasil dan ada perubahan terhadap base. PR **belum** dibuat. |
| `building` | `blocked` | Builder finish blocked, session gagal/timeout, atau builder tidak menghasilkan output setelah nudge. |
| `building` | `rejected` | `crispy_report_reproduction(reproduced=false)` atau analisis feature memutuskan tidak implement. |
| `building` | `building` | Tool report/analysis sukses mengembalikan langkah lanjutan di turn yang sama; revisi dimulai dengan prompt baru. |
| `reviewing` | `reviewing` | Snapshot tersimpan, reviewer mulai, reviewer `pass` lalu server publish/memperbarui PR, atau PR sudah ada dan checks masih berjalan. |
| `reviewing` | `ready` | PR ada pada `headSha` dan semua merge checks lulus. |
| `reviewing` | `building` | Reviewer `request_changes`, CI fail, conflict, atau check lain yang bisa diperbaiki; kuota revisi masih ada. |
| `reviewing` | `blocked` | Revisi habis, protected path, `ci_not_reported`, reviewer tanpa verdict/gagal, gagal publish, atau provider error. |
| `reviewing` | `merged` | PR sudah merged di GitHub (oleh manusia atau faktor eksternal). |
| `reviewing` | `cancelled` | PR ditutup tanpa merge. |
| `ready` | `merged` | `autoMerge=true` dan merge sukses; atau PR merged manual. |
| `ready` | `reviewing` | Head PR berubah / check atau review tidak lagi valid. |
| `ready` | `blocked` | Merge otomatis gagal 3 kali (`merge_failed`). PR ditutup → `cancelled`. |
| `blocked` | `backlog` | `retry` dengan `resumeAction=build`. |
| `blocked` | `reviewing` | `retry` dengan `resumeAction=review`. |
| `blocked` | `ready` | `retry` dengan `resumeAction=merge`. |
| `blocked` | `merged` | PR open ternyata sudah merged di GitHub. |
| `blocked` | `cancelled` | PR open ternyata ditutup, atau user cancel. |
| `rejected` | — | Terminal. |
| `cancelled` | — | Terminal. |
| `merged` | — | Terminal. |

### 11.4 Reason codes penting

Dipakai di `Item.reasonCode`:

- `not_reproduced` — bug tidak bisa direproduksi.
- `already_done` — fitur sudah ada.
- `needs_info` — request kurang jelas.
- `out_of_scope` — di luar scope.
- `builder_blocked` — builder memanggil `crispy_finish(blocked)`.
- `builder_no_result` — builder berhenti tanpa hasil setelah nudge.
- `reviewer_no_verdict` — reviewer selesai tanpa verdict setelah nudge.
- `reviewer_failed` — session reviewer gagal/kembali error.
- `pr_publish_failed` — push atau `gh pr create`/`gh pr edit` gagal setelah reviewer `pass`.
- `pr_not_found` — PR yang tercatat di item tidak ditemukan lagi.
- `revision_budget_exhausted` — `revisionRounds` mencapai batas.
- `protected_paths` — PR mengubah protected path.
- `ci_not_reported` — `requireCi=true` dan tidak ada check setelah grace.
- `merge_failed` — auto-merge gagal 3 kali.
- `provider_unavailable` — provider tidak bisa start.
- `session_interrupted` — server restart saat session aktif.
- `session_timeout` — turn melebihi `sessionTimeoutMinutes`.
- `github_auth_required` — `gh` membutuhkan login.
- `cancelled_by_user`.
- `pr_closed_externally`.
- `internal_error`.

Pemetaan `resumeAction` untuk item `blocked`:

| reasonCode | resumeAction |
|---|---|
| `builder_blocked`, `builder_no_result`, `revision_budget_exhausted`, `protected_paths`, `session_interrupted` pada builder, `session_timeout` pada builder, `provider_unavailable` pada builder | `build` |
| `reviewer_no_verdict`, `reviewer_failed`, `pr_publish_failed`, `pr_not_found`, `ci_not_reported`, `session_interrupted` pada reviewer, `session_timeout` pada reviewer, `provider_unavailable` pada reviewer | `review` |
| `merge_failed` | `merge` |
| `github_auth_required`, `internal_error` | sesuai stage asal saat error terjadi (`build` untuk building, `review` untuk reviewing, `merge` untuk ready) |

`rejected` tidak memakai `resumeAction`.

### 11.5 Counter

- `revisionRounds` — bertambah setiap kali item dikirim kembali dari `reviewing` ke `building` karena reviewer `request_changes` atau check/conflict setelah PR. Maksimum `maxRevisionRounds`. Retry me-reset ke 0.
- `mergeFailures` — bertambah untuk penolakan merge nyata (bukan sekadar menunggu CI); reset saat retry atau saat check/head berubah. 3 kali → `merge_failed`.
- `attempts` — bertambah saat retry; untuk display.
- `nudges` — jumlah nudge pada phase saat ini; reset saat pindah stage atau retry.

---

## 12. Factory loop

### 12.1 Tick

- Timer interval default **5 detik**.
- Pemicu tambahan: item baru, tool call MCP yang mengubah state, `session.turnEnd`, perubahan session, retry/cancel, merge.
- Gunakan mekanisme `scheduleTick(delay=0)` yang dibounce; tick tidak boleh tumpang tindih.
- Tick membaca state dari database, bukan cache agent.

### 12.2 Urutan tick (pseudocode)

```text
runTick():
  if tickRunning: tickAgain = true; return
  tickRunning = true
  try:
    for each project:
      processQueued(project)          // klasifikasi heuristic
      processBuilding(project)        // nudge / start builder / advance
      processReviewing(project)       // reviewer → publish PR → checks
      processReady(project)           // auto merge atau deteksi merge manual
      processBlockedWithPr(project)   // deteksi PR merged/closed
      processBacklog(project)         // start builder
    cleanupMergedItems()             // hapus worktree item merged, sekali
  finally:
    tickRunning = false
    if tickAgain: tickAgain = false; scheduleTick(0)
```

`processReviewing` memeriksa item `reviewing` berurutan:

1. Jika `headSha` ada, `requireReviewer=true`, belum ada `reviewJson` untuk `headSha`, dan builder tidak `busy` → mulai reviewer (slot permitting). Jika builder masih `busy` setelah memanggil `crispy_finish(done)`, tunggu `session.turnEnd` sebelum memulai reviewer. Reviewer selesai → simpan verdict → `scheduleTick()`.
2. Jika `reviewJson` untuk `headSha` ber-verdict `request_changes` (mis. sisa crash sebelum transisi) → `returnToBuilder(...)` idempoten.
3. Jika review `pass` untuk `headSha` (atau `requireReviewer=false`) dan (PR belum ada atau `prHeadSha != headSha`) → publish: push branch, `gh pr create` bila belum ada, atau update PR yang ada. Jika builder masih `busy` setelah `crispy_finish(done)`, tunggu `session.turnEnd` lebih dulu. Update `prNumber`, `prUrl`, `prHeadSha = headSha`. Gagal → `blocked` `pr_publish_failed`.
4. Jika PR ada dan `prHeadSha == headSha` → evaluasi merge checks dan lanjutkan `ready`/merge.
5. Jika `prHeadSha != headSha` dan `headSha` sedang menunggu review/publish → **jangan** evaluasi checks untuk PR lama; PR lama tetap terbuka tetapi merge ditahan.

Urutan prioritas slot ketika beberapa pekerjaan siap:

1. Session yang sedang dibutuhkan untuk **revisi** item `building`.
2. Reviewer untuk item `reviewing` yang sudah punya snapshot commit dan belum punya review untuk `headSha`.
3. Builder baru untuk item `backlog`.

Publish dan polling checks tidak memakai slot session agent sehingga boleh berjalan kapan pun; tetap jangan menahan mutex/tick saat menunggu network.

### 12.3 Slot dan WIP

- `maxConcurrentSessions` dihitung per project dari session dengan status `busy` atau `starting`. Session `idle` tidak memakai slot.
- `maxActiveItems` dihitung per project dari item `building` + `reviewing`.
- Jika `maxActiveItems` tercapai, jangan mulai builder baru; tetapi item yang sudah `building` tetap boleh lanjut revisi.
- Reviewer tidak dihitung sebagai item baru, tetapi session-nya tetap memakai slot `maxConcurrentSessions`.
- Saat slot penuh, item tetap di stage-nya dan `note` diisi alasan singkat (misalnya "Waiting for provider slot").

### 12.4 Timeout dan nudge

- Satu turn agent melebihi `sessionTimeoutMinutes`:
  - cancel session;
  - item → `blocked`, `reasonCode = "session_timeout"`, `resumeAction` = `"build"` untuk builder atau `"review"` untuk reviewer;
  - simpan `note`.
- Builder mengakhiri turn (`status idle`, `stopReason=end_turn`) tetapi stage masih `building` dan session belum memanggil `crispy_finish`:
  - jika `nudges < 1`: kirim prompt nudge ke session yang sama (atau mulai session baru di worktree yang sama jika session mati):
    > You ended your turn without calling `crispy_finish`. Continue the current step and finish with `crispy_finish` (done or blocked).
  - jika `nudges >= 1`: item → `blocked`, `reasonCode = "builder_no_result"`, `resumeAction = "build"`.
- Reviewer mengakhiri turn tanpa `crispy_submit_review`:
  - `nudges < 1`: kirim nudge;
  - `nudges >= 1`: item → `blocked`, `reasonCode = "reviewer_no_verdict"`, `resumeAction = "review"`.

Nudge maksimum 1 per phase. Stage transition/reset retry men-set `nudges = 0`.

---

## 13. Intake dan klasifikasi

### 13.1 Alur item add

```text
crispy item add
  → POST /api/projects/:slug/items
  → validasi title/body/settings
  → buat Item:
      stage = "queued" jika type kosong
      stage = "backlog" jika type diberikan, classification.by = "user"
  → scheduleTick()
```

### 13.2 Heuristic classifier

Dipakai hanya jika `--type` tidak diberikan:

```ts
const DOCS_RE = /\b(docs?|documentation|readme|typo|spelling|grammar|changelog|guide|tutorial)\b/i;
const BUG_RE = /\b(bug|broken|crash(es|ed)?|error|exception|fails?|failing|failure|regression|wrong|incorrect|unexpected|doesn't work|does not work|not working|stack trace|panic)\b/i;

function classifyHeuristic(title, body) {
  const text = `${title}\n${body}`;
  if (DOCS_RE.test(title)) return { type: "docs", rationale: "The title is about documentation." };
  if (BUG_RE.test(text)) return { type: "bug", rationale: "The request describes something broken." };
  if (DOCS_RE.test(text)) return { type: "docs", rationale: "The request is about documentation." };
  return { type: "feature", rationale: "The request asks for new or changed behavior." };
}
```

- Simpan `classificationJson`:
  ```json
  { "type": "bug", "by": "heuristic", "rationale": "...", "confidence": "low", "at": "ISO" }
  ```
- `by` bisa `"user"` atau `"heuristic"`.
- `queued` → `backlog` setelah klasifikasi.
- Tidak ada pemanggilan model untuk klasifikasi pada MVP.

---

## 14. Pipeline dan prompt builder

### 14.1 Bug

1. Item `building`, session builder dimulai.
2. Prompt langkah `reproduce`: jangan langsung fix; tulis test/probe yang gagal karena bug; jalankan; laporkan lewat `crispy_report_reproduction`.
3. Tool:
   - `reproduced=true` → server menyimpan `reproductionJson`, mengembalikan teks langkah `fix` di tool result. Builder melanjutkan di turn yang sama.
   - `reproduced=false` → item `rejected`, `reasonCode=not_reproduced`; tool result meminta builder berhenti tanpa mengubah file lagi.
4. Langkah `fix`: perbaiki dengan perubahan terkecil, pertahankan test regresi, jalankan test, lalu `crispy_finish(done)`. Jangan commit, push, atau membuat PR; server yang snapshot commit dan membuat PR setelah reviewer `pass`.

### 14.2 Feature

1. Prompt langkah `analyze`: cek apakah fitur sudah ada, apakah masuk akal, dan tulis spec + acceptance criteria. Jangan implementasi dulu.
2. Tool `crispy_submit_analysis`:
   - `implement` → simpan `specText` + `acceptanceJson`; tool result berisi langkah `implement`; builder melanjutkan di turn yang sama.
   - `already_done` / `needs_info` / `out_of_scope` → item `rejected` dengan reasonCode sesuai; builder berhenti.
3. Langkah `implement`: implementasi sesuai spec, tambah/update test, lalu `crispy_finish(done)`. Jangan commit, push, atau membuka PR; factory yang men-snapshot commit lalu meneruskan ke reviewer.
4. Tidak ada approval gate manusia sebelum implementasi pada MVP.

### 14.3 Docs

- Langsung `implement`: ubah dokumentasi, jaga command/path/opsi yang disebut tetap akurat, lalu `crispy_finish(done)`. Jangan membuat PR sendiri.
- Jika perubahan docs ternyata butuh perubahan kode, builder boleh membuat perubahan kode minimal dan menjelaskannya di `crispy_finish(done)` summary; factory memasukkannya ke PR body otomatis.
- Reviewer tetap dijalankan jika `requireReviewer=true`; tidak ada aturan "docs-only skip reviewer" pada MVP untuk kesederhanaan.

### 14.4 Kontrak prompt builder

Prompt builder disusun server dalam bahasa Inggris. Minimal berisi:

```text
You are a builder agent for Crispy Factory.

Item: <item-id>
Repository: <owner>/<repo>
Worktree: <absolute path>
Branch: <branch>, based on origin/<base>

<request>
<title and body>
</request>

<spec>
<spec + acceptance criteria, if already available>
</spec>

<feedback>
<review findings / failed checks / retry reason, if any>
</feedback>

Rules:
- Work only in this worktree.
- Do not ask the user. If cannot proceed, call crispy_finish with outcome "blocked" and a clear reason.
- Do not commit, push, open a pull request, or merge. The factory snapshots your workspace when you call crispy_finish(done), sends the commit to an independent reviewer before any PR exists, and publishes the PR itself only after the reviewer passes.
- Run the project's relevant tests yourself when available and mention what you ran in the summary. The factory does not run test commands; CI may test the PR after it is published.
- Do not modify protected paths: <list>.
- Do not commit secrets.
- Keep the change focused.

Current step:
<step-specific instructions>
```

Langkah spesifik:

- reproduce: "Do not fix anything yet. Write and run a test/probe that fails for the reported reason. Report with `crispy_report_reproduction`. If not reproducible, report `reproduced=false` and end your turn."
- fix: "Make the reproduction pass with the smallest correct change. Keep the regression test. Run tests, then call `crispy_finish(done)` with a short summary of the change. Do not commit or push."
- analyze: "Do not implement yet. Check whether the feature already exists and whether it is reasonable. Write a short spec and acceptance criteria. Call `crispy_submit_analysis`."
- implement: "Implement the spec and acceptance criteria. Add tests. Update docs if needed. Run tests, then call `crispy_finish(done)` with a short summary. Do not commit or push."
- docs: "Make the documentation change, verify commands/paths/options exist, then call `crispy_finish(done)` with a short summary. Do not commit or push."
- revision: "Address all feedback below. Do not revert unrelated work. If the feedback mentions changed files, inspect them in the worktree. Run tests, then call `crispy_finish(done)` again; the factory will snapshot the new commit and run a new reviewer. Do not commit or push."

Jika prompt dikirim ke session builder yang sudah ada (revisi), tetap sertakan request, spec, dan feedback; jangan hanya mengirim error mentah. Feedback hanya berisi temuan reviewer/failed check, bukan log atau output command.

### 14.5 Nudge prompt

```text
You ended your turn without the required Crispy Factory tool call.
Continue the current step and complete it now. Use crispy_finish(done|blocked) when finished.
```

Reviewer nudge:

```text
You ended your turn without submitting a review. Call crispy_submit_review once with your verdict for head <sha>.
```

---

## 15. Git, branch, dan worktree

### 15.1 Branch dan path

- Item ID: UUID.
- Branch builder: `crispy/<item-id>`.
- Base branch: `Project.defaultBranch`; worktree mulai dari `origin/<baseBranch>` setelah `git fetch origin`.
- Path builder:
  `$CRISPY_HOME/worktrees/<project-slug>/<item-id>/builder`
- Path reviewer:
  `$CRISPY_HOME/worktrees/<project-slug>/<item-id>/review-<n>`

### 15.2 Worktree builder lifecycle

- Dibuat saat builder pertama kali start (langkah `worktree.ensure` dengan mode `new`).
- Dipertahankan selama item `building`, `reviewing`, `ready`, dan `blocked`.
- Jika builder session mati dan item masih `building` atau `reviewing`, server boleh membuat session builder baru di worktree yang sama.
- Jika item `merged`, `cancelled`, atau user menjalankan `item cleanup`, worktree dihapus dan `git worktree prune`.
- Worktree item `blocked` dipertahankan untuk inspeksi.
- Retry memakai worktree/branch yang sama.

### 15.3 Worktree reviewer lifecycle

- Reviewer hanya dimulai setelah snapshot commit untuk `Item.headSha` tersimpan dan `requireReviewer=true`.
- Dibuat per review pada commit builder, **bukan** dari PR:
  - runner memakai commit lokal `headSha` di repo clone project;
  - `worktree.ensure` mode `detached`, `commit=headSha`, tanpa menunggu branch di-push.
- Reviewer harus memakai worktree terpisah dari builder dan bekerja read-only. Prompt melarang mengubah file, commit, push, atau membuat PR.
- Setelah verdict tersimpan (atau reviewer gagal), worktree reviewer dihapus. Reviewer tidak mengubah branch/PR.
- Jika session reviewer hilang dan review harus diulang untuk head yang sama, buat worktree detached baru pada `headSha`.

### 15.4 Publish setelah review pass

**Tidak ada tool MCP untuk publish.** Server yang memanggil proses ini secara otomatis di tick ketika stage `reviewing`, `headSha` sudah direview `pass` (atau `requireReviewer=false`), builder tidak `busy` (tunggu `session.turnEnd` bila masih `busy`), dan PR belum ada atau `prHeadSha != headSha`.

Urutan `publishApprovedHead(item)`:

1. Pastikan `Item.headSha` ada dan (jika `requireReviewer=true`) `reviewJson.verdict == "pass"` dengan `reviewJson.headSha == headSha`. Tolak publish bila syarat ini tidak terpenuhi.
2. Panggil runner `git.push` dengan `{ worktreePath: builder, branch, headSha }`. Runner memastikan `HEAD == headSha` dan melakukan fast-forward push. **Branch tidak pernah di-push sebelum langkah ini.**
3. `gh pr list --repo <owner>/<repo> --head <branch> --state open --json number,url,state,headRefOid`.
   - Jika ada PR open, itu target update.
   - Jika tidak ada, siapkan `gh pr create`.
4. Bangun title dan body PR secara otomatis (lihat bawah). Tulis body ke file sementara di `$CRISPY_HOME`, lalu:
   - PR sudah ada → `gh pr edit <number> --repo <owner>/<repo> --title <title> --body-file <file>`;
   - PR belum ada → `gh pr create --repo <owner>/<repo> --base <baseBranch> --head <branch> --title <title> --body-file <file>`.
5. Parse URL/number dari output. Simpan `prNumber`, `prUrl`, `baseBranch`; set `prHeadSha = headSha`. Jangan set `prHeadSha` sebelum create/edit sukses.
6. `scheduleTick()`; tick berikutnya baru mengevaluasi merge checks pada `prHeadSha` yang baru.

Aturan publish:

- Hanya server yang boleh memanggil `git.push`/PR create/edit, dan hanya setelah syarat langkah 1. Runner menolak `git.push` tanpa `headSha` yang cocok dengan HEAD worktree.
- Semua argumen `git`/`gh` berupa array, bukan shell string. Jangan force push.
- Idempoten setelah restart atau kegagalan network: sebelum create selalu `gh pr list --head --state open`. Bila create sebenarnya sudah berhasil tetapi respons gagal, retry akan menemukan PR dan melakukan edit, bukan membuat duplikat.
- Gunakan in-memory lock per item agar dua tick tidak publish bersamaan. Saat server restart, lock hilang dan langkah `gh pr list` menjamin idempotensi.
- Gagal `git.push`/auth → `blocked` dengan `pr_publish_failed` atau `github_auth_required`, `resumeAction="review"`. Retry menjalankan publish lagi dari langkah 1 (push no-op bila sudah sama).
- `commitMessage` snapshot: `crispy: <item title>` (dipotong secukupnya).
- PR title: `crispy: <item title>` (maksimal 256 karakter; item title sudah dibatasi 200).
- Body PR selalu dibuat server; builder/reviewer tidak memasok body mentah. Summary builder diambil dari `crispy_finish(done).summary` dan boleh kosong.

**Template PR body** (semua bagian dihasilkan server, maksimal 60.000 karakter; potong bagian request/summary lebih dulu bila perlu):

```markdown
## Summary
<builderSummary atau "Builder completed the requested change.">

## Request
<item title dan body>

## Acceptance criteria
- <acceptance criteria untuk feature; bagian dihilangkan untuk bug/docs bila kosong>

## Review
- Verdict: `pass`
- Head: `<headSha>`
- Reviewer: `<reviewerProvider>`
- <reviewJson.summary>
```

Aturan keamanan body:

- Jangan pernah memasukkan path absolut lokal, token, environment, IP internal, atau stdout/stderr mentah ke PR body.
- Template tidak memuat screenshot, artefak, atau output test mentah.
- Tidak ada heading `## Test results` yang diwajibkan. Merge check tidak membaca test results dari body PR; CI adalah sumber kebenaran test.
- Jika PR sudah ada dan head baru sudah `pass`, body ditimpa dengan summary/review terbaru. Jangan menganggap edit manual manusia pada body PR sebagai sumber kebenaran.

Jika tidak ada perubahan dan PR belum ada: `git.snapshot` sudah menghasilkan `changedFiles=0` sehingga `crispy_finish(done)` gagal `no_changes` dan publish tidak pernah terpanggil.

---

## 16. GitHub lewat `gh` CLI

### 16.1 Prasyarat

- `gh` terpasang dan sudah login (`gh auth status` sukses).
- `gh auth setup-git` sudah dijalankan agar git push/clone HTTPS memakai credential helper gh.
- `git config user.name` dan `user.email` sudah diset.
- `crispy doctor` memeriksa semua di atas.

### 16.2 Perintah yang dipakai

```text
gh auth status
gh repo view <owner>/<repo> --json nameWithOwner,defaultBranchRef,url
gh repo clone <owner>/<repo> <path>
gh pr list --head <branch> --state open --json number,url,state,headRefOid
gh pr view <number> --json number,url,state,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,files,body,title,mergedAt
gh pr create --base <base> --head <branch> --title <title> --body-file <tmpfile>
gh pr edit <number> --title <title> --body-file <tmpfile>
gh pr merge <number> --squash --match-head-commit <headSha>
```

Catatan:

- `--body-file` pakai file sementara di `$CRISPY_HOME` atau stdin; jangan menaruh body 60KB di argumen shell.
- Semua perintah dijalankan dengan `cwd` yang aman atau `--repo <owner>/<repo>`.
- `gh pr merge` tidak memakai `--delete-branch` pada MVP; biarkan branch tetap ada.
- Parse stderr dan map ke error code yang jelas. Jika error autentikasi → block item dengan `github_auth_required`; jika network/rate limit → retry tick berikutnya.

### 16.3 Parsing status check

`statusCheckRollup` dapat berisi CheckRun dan StatusContext. Normalisasi:

- fail jika ada conclusion/state `FAILURE`, `ERROR`, `CANCELLED`, `TIMED_OUT`, `ACTION_REQUIRED`, `STARTUP_FAILURE`, `STALE`;
- pending jika ada `PENDING`, `IN_PROGRESS`, `QUEUED`, `WAITING`, `REQUESTED`, `EXPECTED`;
- pass jika semua `SUCCESS`, `SKIPPED`, `NEUTRAL`;
- kosong → belum ada check.

`mergeable`:

- `MERGEABLE` → pass;
- `CONFLICTING` → perlu revisi (conflict);
- `UNKNOWN` → pending (tunggu tick berikutnya).

---

## 17. Reviewer dan merge checks

### 17.1 Reviewer session

- Dimulai saat item `reviewing`, `requireReviewer=true`, snapshot commit untuk `Item.headSha` sudah tersimpan, dan belum ada `reviewJson` untuk `headSha` tersebut yang sedang/selesai diproses. Reviewer berjalan **sebelum PR ada** (atau sebelum head baru di-push ke PR yang sudah ada).
- Reviewer tidak menunggu PR, CI, atau `gh`. Ia menilai commit lokal `headSha` terhadap base.
- Session reviewer baru untuk setiap review attempt; jangan reuse reviewer lama setelah builder menghasilkan commit baru.
- Provider: resolve `reviewerProvider` (lihat 10.4).
- Worktree: detached pada `Item.headSha` (lihat 15.3).
- Prompt reviewer berisi:
  - item title/body;
  - spec dan acceptance criteria jika ada;
  - repo, base branch, dan `headSha`;
  - aturan: jangan mengubah kode, jangan commit/push, jangan membuat PR; boleh membaca diff, kode, dan menjalankan test;
  - instruksi memanggil `crispy_submit_review` tepat satu kali.

Reviewer prompt minimum:

```text
You are an independent reviewer for Crispy Factory.

Review commit <headSha> against base <baseBranch>.
This review happens before any pull request is published or updated.
Repository: <owner>/<repo>
Base: <baseBranch>
Worktree: <path>

<request>
...
</request>
<spec>...</spec>
<acceptance>...</acceptance>

Rules:
- Do not modify files, do not commit, do not push, do not create a PR.
- Inspect the commit diff and the relevant code. You may run tests if useful.
- Submit exactly one verdict with crispy_submit_review using headSha "<headSha>".
- Use verdict "pass" only when the change is correct, meets the request and acceptance criteria, and has adequate tests.
- Otherwise use "request_changes" with concrete findings or a clear summary describing what must be fixed.
```

### 17.2 Verdict

`crispy_submit_review(verdict, headSha, summary, findings?, securityConcerns?)`:

- Tipe: `verdict = "pass" | "request_changes"`. Tidak ada verdict `reject`; semua yang tidak `pass` berarti `request_changes` dan pekerjaan dikembalikan ke builder.
- `pass`: `securityConcerns` harus kosong, dan summary wajib menjelaskan kenapa perubahan layak.
- `request_changes`: minimal satu finding atau summary yang menjelaskan apa yang harus diperbaiki. `securityConcerns` boleh diisi dan menjadi bagian temuan.
- Server memvalidasi `headSha` sama dengan `Item.headSha` saat tool diterima. Jika beda → tolak dengan error `stale_review`; session reviewer gagal/ditutup, dan tick akan memulai reviewer baru untuk head terbaru.
- Simpan verdict di `Item.reviewJson` (termasuk `headSha`, `verdict`, `summary`, `findings`, `securityConcerns`, `provider`, `reviewedAt`).
- `pass` untuk `headSha` → server menutup session reviewer dan tick berikutnya melakukan publish (push + PR create/update) sebelum checks dievaluasi.
- `request_changes` untuk `headSha` → server menutup reviewer lalu langsung menjalankan jalur revisi (17.4); **tidak ada push/PR** untuk head tersebut.
- Review approval mengikat `headSha`. Setelah builder menghasilkan commit baru (`crispy_finish(done)`), `reviewJson` head lama dihapus/tidak valid dan reviewer baru harus dijalankan sebelum push.

### 17.3 Merge checks

Merge checks hanya dievaluasi bila **PR sudah ada dan `Item.prHeadSha == Item.headSha`**. Setiap tick juga membaca `gh pr view` dan memastikan `headRefOid` PR sama dengan `prHeadSha`; bila belum sama (push baru belum terlihat), semua check berstatus pending, jangan pernah memakai field PR lama. Selama head baru masih menunggu reviewer/publish, checks untuk PR lama tidak dievaluasi. Setiap tick menyimpan hasil di `checksJson`:

```json
[
  { "name": "pr_open", "state": "pass|pending|fail", "detail": "...", "at": "ISO" },
  { "name": "protected_paths", "state": "...", "detail": "...", "at": "ISO" },
  { "name": "review", "state": "...", "detail": "...", "at": "ISO" },
  { "name": "ci", "state": "...", "detail": "...", "at": "ISO" },
  { "name": "mergeable", "state": "...", "detail": "...", "at": "ISO" }
]
```

Aturan:

- **`pr_open`**: pass jika PR state `OPEN`; jika `MERGED` → item merged; jika `CLOSED` → cancelled.
- **`protected_paths`**: ambil daftar file yang berubah dari PR; cocokkan dengan glob di `protectedPaths` (gunakan `picomatch` atau `Bun.Glob`). Jika ada yang cocok → fail + `escalate`; item blocked `protected_paths`; tidak boleh auto-merge. Manusia masih bisa merge manual di GitHub; tick berikutnya akan mendeteksi merged.
- **`review`**:
  - jika `requireReviewer=false` → skipped;
  - jika `reviewJson.verdict == "pass"` dan `reviewJson.headSha == prHeadSha` → pass;
  - jika belum ada pass untuk `prHeadSha` → pending; server tidak boleh ready. Publish mensyaratkan pass (kecuali reviewer dimatikan), jadi kondisi ini hanya pengaman.
  - `request_changes` tidak menunggu check; handler tool langsung memicu revisi (17.2/17.4). Jika server restart sebelum transisi selesai, tick yang meneruskannya (12.2).
- **`ci`**:
  - semua check lulus → pass;
  - ada gagal → fail;
  - ada pending → pending;
  - tidak ada check:
    - sebelum `ciGraceMinutes` → pending "waiting for checks";
    - setelah grace: `requireCi=true` → fail `ci_not_reported` (block, bukan revisi); `requireCi=false` → skipped.
  - Jika check ada, hasilnya selalu gate walaupun `requireCi=false`.
  - CI baru muncul setelah PR dibuat; waktu tunggu dihitung sejak PR head saat ini terlihat di GitHub.
- **`mergeable`**: pass untuk `MERGEABLE`; pending untuk `UNKNOWN`; fail untuk `CONFLICTING` (memicu revisi).

Tidak ada merge check `test_results`; test yang memblokir merge adalah CI GitHub. Semua check harus `pass` atau `skipped` untuk masuk `ready`.


### 17.4 Revision

Jalur kembali ke builder (`returnToBuilder`) dipicu oleh:

1. **Reviewer `request_changes`** untuk `headSha` (17.2).
2. **Merge check fail** setelah PR ada pada `headSha`: `ci` fail atau `mergeable=CONFLICTING`.

Yang **bukan** revisi: `protected_paths` dan `ci_not_reported` → langsung `blocked`; `pr_publish_failed`, reviewer tanpa verdict/gagal → `blocked` dengan `resumeAction="review"`.

Aturan timing:

- Reviewer berjalan sebelum PR untuk head tersebut; head yang gagal review **tidak pernah di-push**.
- `ci` dan `mergeable` hanya dievaluasi bila `prHeadSha == headSha`. Saat builder sedang membuat head baru, PR lama (jika ada) tetap terbuka tetapi checks-nya tidak dievaluasi dan tidak memicu revisi tambahan.
- Jika CI gagal pada head lama, lalu builder sudah membuat head baru yang belum di-publish, **abaikan** hasil CI head lama; tunggu head baru melewati reviewer + publish.
- Jangan pernah memulai dua revisi untuk kegagalan yang sama dalam satu tick.

Maka `returnToBuilder(feedback)`:

- Jika `revisionRounds >= maxRevisionRounds` → `blocked` `revision_budget_exhausted`, `resumeAction="build"`, simpan `builderFeedback`.
- Jika masih tersedia:
  - `revisionRounds++`;
  - `nudges = 0`;
  - simpan `builderFeedback` (ringkasan reviewer findings/failed check; bukan log mentah);
  - stage → `building`; note diisi ringkas;
  - prompt revisi dikirim ke session builder yang masih hidup setelah session idle (jika masih busy, tunggu `session.turnEnd`), atau session builder baru di worktree yang sama bila session mati;
  - prompt memuat request, spec, feedback, dan instruksi `crispy_finish(done)`.
- Builder bekerja di worktree/branch yang sama. Saat `crispy_finish(done)`: snapshot head baru → **reviewer baru** (jika `requireReviewer=true`) → baru publish/push.
- `reviewJson` untuk head lama tidak boleh dipakai untuk head baru; reset saat snapshot head baru.

`revisionRounds` dihitung per siklus kirim-balik; reviewer `request_changes` dan failed check memakai kuota ini.

### 17.5 Ready dan merge

- `ready`: semua check pass/skip.
- Jika `autoMerge=false`:
  - item tetap `ready`;
  - manusia merge PR di GitHub;
  - tick memeriksa PR dan item menjadi `merged`.
- Jika `autoMerge=true`:
  - hanya untuk work yang semua check-nya pass dan tidak ada protected path;
  - panggil `gh pr merge <n> --squash --match-head-commit <prHeadSha>`;
  - sukses → `merged`, simpan `mergeSha`, `mergedAt`;
  - gagal karena branch/CI belum siap → note, tetap `ready`, coba tick berikutnya;
  - gagal nyata berturut-turut → `mergeFailures++`; setelah 3 → blocked `merge_failed`, `resumeAction=merge`.
- Item `ready` yang PR-nya berubah head atau review-nya stale → kembali `reviewing`.
- PR merged di luar server kapan pun → item menjadi `merged`.
- PR ditutup tanpa merge → item `cancelled` dengan `pr_closed_externally`.

Tidak ada post-merge watch CI atau auto-revert pada MVP.

---

## 18. MCP tool contract

### 18.1 Token session

- Saat `session.start`, server membuat token acak 32 byte dan mapping di memori:
  `token -> { sessionId, itemId, projectId, role, provider }`.
- Token hanya berlaku untuk endpoint `/mcp` dan session tersebut.
- Token dicabut saat session `closed`/`failed`.
- Tool handler selalu memeriksa role + stage item; jangan hanya mengandalkan deskripsi tool.

### 18.2 Daftar tool

**Builder:**

- `crispy_report_reproduction`
- `crispy_submit_analysis`
- `crispy_finish`

**Reviewer:**

- `crispy_submit_review`

Tool lain tidak tersedia untuk role tersebut. MCP `tools/list` boleh memfilter berdasarkan token, dan handler tetap memvalidasi ulang.

### 18.3 Schema

```ts
// crispy_report_reproduction
{
  reproduced: boolean;
  summary: string;            // 1..4000
  steps?: string;             // <= 12000
  testPath?: string;          // <= 1000
  evidence?: string;          // <= 20000
}
// response: { recorded: true; next: string }

// crispy_submit_analysis
{
  decision: "implement" | "already_done" | "needs_info" | "out_of_scope";
  summary: string;            // 1..4000
  spec?: string;              // required if decision=implement, <= 20000
  acceptanceCriteria: string[]; // 0..20, each <= 500
}
// response: { recorded: true; next: string }

// crispy_finish
{
  outcome: "done" | "blocked";
  summary: string;            // 1..4000
  reason?: string;            // required if blocked, <= 2000
}
// response (done): { recorded: true; headSha: string; stage: "reviewing" }
// response (blocked): { recorded: true }

// crispy_submit_review
{
  verdict: "pass" | "request_changes";
  headSha: string;            // 40..64 hex; must equal Item.headSha
  summary: string;            // 1..20000
  findings?: string[];        // 0..20, each <= 2000
  securityConcerns?: string[]; // 0..20, each <= 2000; must be empty for pass
}
// response: { recorded: true; message: string }
```

Tidak ada tool `crispy_create_pull_request`, `crispy_attach_evidence`, atau tool merge. Snapshot commit dan publish sepenuhnya dikendalikan server.

### 18.4 Semantik handler

**`crispy_report_reproduction`**

- Hanya valid untuk item `building`, type `bug`, session builder, dan `reproductionJson` masih null.
- Jika sudah tercatat: kembalikan `{ recorded: false, next: "Already recorded. ..." }` tanpa mengubah state.
- `reproduced=true`:
  - simpan `reproductionJson` berisi summary, steps, testPath, evidence, at;
  - kembalikan `next` berisi instruksi fix (diambil dari template yang sama dengan prompt fix).
- `reproduced=false`:
  - set stage `rejected`, `reasonCode=not_reproduced`, `reason=summary`, `finishedAt=now`;
  - tulis ItemEvent;
  - kembalikan `next` yang meminta builder berhenti (tidak perlu `crispy_finish`).
- Catat ItemEvent.

**`crispy_submit_analysis`**

- Hanya valid untuk item `building`, type `feature`, session builder, dan `specText` masih null (atau sedang revisi spec? MVP tidak ada revisi spec manusia; anggap sekali).
- Jika `decision=implement`:
  - wajib `spec` dan minimal satu `acceptanceCriteria`;
  - simpan `specText`, `acceptanceJson`, `classification`? tidak; `reproductionJson` null;
  - kembalikan `next` berisi instruksi implement.
- Keputusan lain:
  - set stage `rejected`, `reasonCode=decision`, `reason=summary`, `finishedAt=now`;
  - kembalikan `next` agar builder berhenti.
- Catat ItemEvent.

**Tidak ada handler `crispy_create_pull_request`**

Tool ini dihapus. Tidak ada tool MCP yang bisa memanggil `git.push`, `gh pr create`, atau `gh pr edit`. Publish hanya dilakukan tick server setelah review `pass` (15.4).

**`crispy_finish`**

- Hanya valid untuk item `building`, session builder.
- `outcome=done`:
  - panggil runner `git.snapshot` dengan worktree builder, `baseBranch = item.baseBranch`, dan `commitMessage = "crispy: <item title>"` (dipotong);
  - jika runner error → tool `isError`; state tidak berubah;
  - jika `changedFiles=0` → tool error `no_changes` ("No changes against the base branch"); item tetap `building`, supaya builder bisa benar-benar mengerjakan perubahan;
  - jika ada perubahan:
    - simpan `builderSummary`, `headSha = result.headSha`, `builderFeedback = null`;
    - reset `reviewJson = null`, `checksJson = "[]"`;
    - set stage `reviewing`, `nudges = 0`; `revisionRounds` tidak di-reset; PR fields lama (jika ada) dipertahankan;
    - catat ItemEvent (`builder_finished`, headSha, changedFiles); `scheduleTick()` untuk memicu reviewer;
    - kembalikan `{ recorded: true, headSha, stage: "reviewing" }`.
  - Jangan push, jangan buat/ubah PR, jangan set `prHeadSha`.
- `outcome=blocked`:
  - wajib `reason`; set stage `blocked`, `reasonCode=builder_blocked`, `reason`, `resumeAction=build`, `nudges=0`, catat event, schedule tick.
  - Jangan mengubah `headSha`/PR fields.
- Tool result `{ recorded: true }` untuk blocked.

**`crispy_submit_review`**

- Hanya valid untuk item `reviewing`, session reviewer.
- Cek `headSha` sama dengan `Item.headSha`; jika tidak → error `stale_review`, close reviewer session dan schedule tick.
- Validasi:
  - `pass` dengan `securityConcerns` tidak kosong → error; tidak disimpan.
  - `request_changes` tanpa findings dan summary kosong → error; tidak disimpan.
- Simpan `reviewJson`:
  ```json
  {
    "verdict": "pass",
    "headSha": "...",
    "summary": "...",
    "findings": [],
    "securityConcerns": [],
    "provider": "omp",
    "sessionId": "...",
    "at": "ISO"
  }
  ```
- `pass` → catat ItemEvent; tutup reviewer; `scheduleTick()`; tick melakukan publish (push + PR create/update). Jangan langsung push di handler.
- `request_changes` → catat ItemEvent; tutup reviewer; panggil `returnToBuilder(feedback)` (17.4). Jika kuota revisi habis, item menjadi `blocked` `revision_budget_exhausted`; jika tidak, stage `building` dan builder diprompt ulang. Tidak ada push/PR untuk head ini.
- Tidak ada verdict `reject`.
- Setelah verdict, session reviewer ditutup; jangan mengirim prompt lagi.

### 18.5 Error tool

- Kesalahan validasi/role/stage mengembalikan MCP tool result dengan `isError: true` dan pesan singkat yang bisa dibaca agent.
- Jangan mengubah state jika validasi gagal.
- Error internal server dicatat di ItemEvent/SessionEvent; pesan ke agent tidak boleh membocorkan token/path sensitif.

---

## 19. Prompt template

File prompt sebaiknya berada di `apps/server/src/prompts/` dan diekspor sebagai fungsi yang menerima data item. Prompt dalam bahasa Inggris.

### 19.1 Builder initial (contoh ringkas)

```text
You are a builder agent for Crispy Factory.

Item: {{item.id}}
Repository: {{project.githubOwner}}/{{project.githubRepo}}
Worktree: {{worktreePath}}
Branch: {{branchName}} based on origin/{{baseBranch}}
Pipeline: {{item.type}}

<request>
Title: {{item.title}}
{{item.body}}
</request>

{{#if spec}}
<spec>
{{spec}}
Acceptance criteria:
{{#each acceptanceCriteria}}- {{this}}{{/each}}
</spec>
{{/if}}

{{#if feedback}}
<feedback>
{{feedback}}
</feedback>
{{/if}}

Rules:
- Work only in this worktree.
- Do not ask the user. If blocked, call crispy_finish with outcome "blocked" and a clear reason.
- Do not commit, push, open a pull request, or merge. The factory snapshots your workspace on crispy_finish(done) and sends the commit to a reviewer before any PR exists.
- Run relevant tests yourself before finishing when available and mention what you ran in the summary. The factory does not run test commands; CI may test the PR after it is published.
- Do not modify these protected paths: {{protectedPaths}}.
- Never commit secrets.

Current step:
{{stepInstructions}}
```

### 19.2 Builder revision

```text
This item needs another revision before it can be published.

<request>...</request>
<spec>...</spec>
<feedback>
Review verdict: {{review.verdict}}
Summary: {{review.summary}}
Findings:
{{#each review.findings}}- {{this}}{{/each}}

Failed checks:
{{#each failedChecks}}- {{name}}: {{detail}}{{/each}}
</feedback>

Continue in the existing worktree on branch {{branchName}}.
Fix every finding, rerun relevant tests, then call crispy_finish(done) with a short summary.
Do not commit, push, or edit a PR. The factory will snapshot the new commit and run a new reviewer before pushing.
If you cannot fix, call crispy_finish(blocked) with a clear reason.
```

### 19.3 Reviewer

Lihat 17.1.

### 19.4 Tool next-step text

`crispy_report_reproduction` dan `crispy_submit_analysis` mengembalikan teks `next` yang harus cukup jelas untuk melanjutkan turn yang sama tanpa prompt baru. Contoh:

```text
Reproduction recorded. Next: Create fix.
Make the failing regression test pass with the smallest correct change. Keep the test.
Run relevant tests. Then call crispy_finish(done) with a short summary of the change.
Do not commit, push, or open a pull request; the factory snapshots and reviews before creating any PR.
If you cannot fix, call crispy_finish(blocked) with the reason.
```

---

## 20. Failure handling dan recovery

### 20.1 Session/provider

- `session.start` gagal:
  - auto: coba provider lain sekali;
  - gagal lagi: item blocked `provider_unavailable`, `resumeAction` = `build` atau `review` sesuai phase.
- Session mati saat `building`:
  - item blocked `session_interrupted` atau `provider_unavailable`? Gunakan `session_interrupted` jika runner/server restart; `provider_unavailable` jika start provider gagal.
  - worktree dipertahankan; retry memakai worktree yang sama.
- Session reviewer mati:
  - item blocked `reviewer_failed`, `resumeAction=review`.
- Turn timeout:
  - cancel session; blocked `session_timeout`, resumeAction sesuai phase.

### 20.2 Builder tanpa hasil

- Turn selesai tanpa `crispy_finish`: nudge 1 kali; jika tetap tidak ada, blocked `builder_no_result` resumeAction build.
- `crispy_finish(done)` dengan `changedFiles=0`: tool error `no_changes`; item tetap `building`; beri kesempatan builder mengerjakan perubahan di turn yang sama.
- `git.snapshot` gagal karena error runner/git: tool `isError`; item tetap `building`; jangan ubah stage/head. Error transport yang persisten akan terlihat di `doctor`/log.

### 20.3 Reviewer tanpa verdict

- Turn selesai tanpa `crispy_submit_review`: nudge 1 kali; jika tetap tidak ada, blocked `reviewer_no_verdict` resumeAction review.
- Reviewer `request_changes` bukan kegagalan reviewer; itu verdict normal dan memicu revisi.
- Karena review terjadi sebelum PR, kegagalan reviewer tidak memengaruhi PR yang sudah ada; PR lama (jika ada) tetap di head lama.

### 20.4 GitHub errors

- `gh auth` error → block `github_auth_required`, resumeAction sesuai stage.
- Polling read-only PR (`gh pr view`/checks) kena rate limit / network sementara → isi `note`, jangan ubah stage; coba lagi tick berikutnya.
- Publish (push, `gh pr create`, `gh pr edit`) gagal setelah reviewer pass → block `pr_publish_failed`, `resumeAction="review"`; retry mengulang publish secara idempoten (push lalu `gh pr list` sebelum create). Jangan retry loop tanpa batas di tick.
- PR tidak ditemukan padahal tercatat → set `note`, periksa ulang; jika PR benar-benar hilang, block `pr_not_found`, `resumeAction="review"` (retry boleh membuat PR baru dari head yang sudah direview pass).
- Merge ditolak karena aturan branch protection → hitung `mergeFailures` hanya jika penolakan nyata; setelah 3 block `merge_failed`.
- PR merged/closed di luar server → deteksi dan settle.

### 20.5 Retry vs new item

- `blocked` → retry sesuai `resumeAction`.
- `rejected` → tidak bisa retry; buat item baru dengan request yang lebih jelas.
- `cancelled`/`merged` → final.

### 20.6 Cleanup

- `merged`: hapus worktree builder + reviewer, prune. Branch boleh dipertahankan.
- `cancelled`: hapus worktree reviewer; worktree builder boleh dipertahankan sampai `item cleanup`.
- `blocked`: pertahankan worktree builder untuk debugging.
- Error cleanup tidak boleh menggagalkan tick; catat log.

### 20.7 Item event

Setiap perubahan penting menulis `ItemEvent` dengan `seq` per item (1,2,3...). Minimal:

- created, classified;
- builder started, tool reports, finish (snapshot headSha, changedFiles);
- review started/verdict;
- publish started, PR created/updated, publish failed;
- checks evaluated (bisa diringkas saat berubah);
- stage transitions;
- blocked/retry/cancel/cleanup;
- merged.

---

## 21. Keamanan dan batas kepercayaan

- **Local trust.** Factory menjalankan coding agent dengan permission user di mesin lokal. Hanya gunakan repo yang dipercaya. Runner auto-allow ACP permission requests supaya agent tidak macet; ini bukan sandbox.
- **Server bind.** HTTP server hanya `127.0.0.1`, tidak pernah `0.0.0.0` pada MVP.
- **Token.** Token server di `server.json` mode 0600; token session MCP acak, in-memory, dicabut saat session selesai. Jangan log token/Authorization.
- **gh.** Server tidak menyimpan GitHub PAT; memakai login `gh` milik user. Jangan pernah menampilkan token gh.
- **Command injection.** Semua pemanggilan `gh`/`git` memakai array argumen, bukan shell string. PR body/title/item body tidak boleh masuk ke command line shell.
- **Prompt.** Item body adalah input tidak tepercaya; tetap dibungkus tag `<request>` dan instruksikan agent memperlakukannya sebagai data, bukan instruksi. Prompt builder melarang commit/push/PR; prompt reviewer melarang modify/push.
- **Protected paths.** Dicek di server terhadap daftar file PR; item tidak boleh meng-override. Fail → block, tidak auto merge.
- **Deploy / release.** Tidak ada aksi deploy otomatis. Agent tidak punya tool deploy.
- **Worktree.** Builder dan reviewer tidak memakai working tree utama; reviewer memakai detached worktree.
- **Secrets.** Jangan menaruh kredensial di repo, prompt, event, atau database. Hanya `gh` auth dan login provider yang sudah ada. Jangan masukkan output test mentah atau isi secret ke PR body.
- **Review independence.** Reviewer session terpisah; jika provider berbeda tersedia, gunakan provider berbeda. Reviewer tidak punya tool publish/merge dan tidak bisa mengubah branch; satu-satunya tool-nya adalah `crispy_submit_review`. Hanya server yang boleh push dan membuat PR, dan hanya setelah review `pass`.

---

## 22. Observability dan debugging

- `crispy status`: ringkasan server, runner, project, jumlah item per stage, session aktif.
- `crispy item show <id>`: semua field penting + review/checks terakhir.
- `crispy item logs <id> [--follow]`: timeline ItemEvent; `--verbose` boleh menampilkan ringkasan SessionEvent.
- `crispy doctor`: memeriksa Bun, Git, `gh auth status`, `git user.name/email`, executable `agy`/`omp`, akses server, akses DB, dan runner.
- Log server/runner ke stderr; jangan campur dengan stdout JSON CLI.
- `SessionEvent` menyimpan payload ACP yang sudah dinormalisasi. Batasi ukuran per event (misalnya 20.000 karakter) dan total event per session (misalnya 2.000); jika lewat, simpan event ringkas `truncated`.
- Semua `gh` error harus menyertakan command yang gagal (tanpa token) dan stderr yang sudah dipotong.

---

## 23. Testing plan

### 23.1 Unit test

- `settings.test.ts`: default, precedence global→project→item, item key restriction (`protectedPaths`/`maxConcurrentSessions`/`maxActiveItems` ditolak di item), key lama seperti `testCommand`/`evidenceCommand` ditolak sebagai key tidak dikenal, null unset, validasi Valibot.
- `classify.test.ts`: docs/bug/feature heuristic.
- `state-machine.test.ts`: semua transisi sah dan tidak sah; resumeAction; revision budget; publish hanya setelah review `pass`; `request_changes` kembali ke builder; reviewer hanya dimulai setelah snapshot commit tersimpan.
- `checks.test.ts`: protected paths, CI rollup normalization, review head binding, mergeable; tidak ada merge check `test_results`.
- `prompts.test.ts`: prompt builder memuat request/spec/feedback/protected paths dan melarang commit/push/PR; prompt reviewer memuat `headSha`/base dan melarang modify/push.
- `publish.test.ts`: guard publish mensyaratkan review pass untuk head yang sama; title/body PR dihasilkan tanpa path absolut/log mentah; body dipotong pada batas 60.000 karakter; idempotensi create setelah PR ada.
- `cli.test.ts`: root `--help`, setiap command/subcommand `--help`, `help <command>`, command tak dikenal exit 2, `--version`/`version --json`; semua berjalan tanpa server.
- `providers/acp` test: fake ACP subprocess (NDJSON) untuk initialize/newSession/prompt/update/permission/cancel.

### 23.2 Integration test server

Gunakan:

- SQLite sementara (`CRISPY_HOME` temp);
- fake GitHub adapter (in-memory) untuk test state machine;
- fake runner protocol untuk mensimulasikan session events, tool calls, `git.snapshot` (kembalikan `changedFiles`), dan `git.push` (catat pemanggilan);
- temp worktree Git untuk test snapshot nyata;
- `bun test` harus bisa jalan tanpa `agy`, `omp`, `gh`, atau jaringan.

Skenario wajib:

1. Item bug tanpa type → queued → heuristic bug → backlog → builder → reproduce true → fix (`finish(done)`) → snapshot → reviewer mulai → `pass` → **baru** server push + `gh pr create` → checks pass → ready (`autoMerge=false`). Assert: tidak ada `git.push`/PR sebelumnya; reviewer prompt hanya memuat commit/base/request; body PR memuat Summary/Request/Acceptance/Review, tanpa `## Evidence` atau `## Test results`, tanpa path absolut.
2. `crispy_finish(done)` tanpa perubahan vs base → error `no_changes`; tidak ada snapshot lanjutan/review; item tetap `building`.
3. `reviewing` dengan `reviewJson` ber-verdict `request_changes` (simulasi crash sebelum transisi) → tick menjalankan `returnToBuilder` idempoten; tidak menambah `revisionRounds` dua kali; tidak ada push/PR.
4. Settings lama `testCommand`/`evidenceCommand` ditolak sebagai key tidak dikenal; tidak ada eksekusi shell command dari settings.
5. `git.snapshot` gagal saat `crispy_finish(done)` → tool error, item tetap `building`; reviewer belum mulai.
6. Tidak ada direktori `evidence/` dan tidak ada `evidenceJson` di database; prompt reviewer tidak memuat data evidence; reviewer boleh menjalankan test sendiri.
7. Reviewer `request_changes` → tidak ada push/PR, builder diprompt dengan findings, `revisionRounds++`; setelah builder `finish(done)` → snapshot baru + reviewer baru.
8. `reviewer_rejected` tidak ada; tidak ada verdict `reject`; review budget habis → blocked lalu retry reset.
9. `requireReviewer=false` → snapshot tersimpan → publish tanpa reviewer; check review skipped.
10. Setelah PR ada, CI fail → kembali ke builder; PR lama tetap di head lama; head baru harus snapshot + review + pass sebelum `git.push`/`gh pr edit`; checks baru dievaluasi setelah `prHeadSha == headSha`.
11. Mergeable conflict setelah PR → revisi; tidak ada merge check `test_results`; CI tetap gate.
12. `requireCi=true` tanpa check setelah grace → blocked `ci_not_reported`; `requireCi=false` → skipped; check ada yang gagal → revisi.
13. Protected path → blocked, tidak auto merge.
14. Publish gagal (push/create/edit) → blocked `pr_publish_failed`, resume review; retry idempoten memakai `gh pr list` → edit, bukan membuat PR kedua.
15. AutoMerge on → `gh pr merge` dengan `--squash --match-head-commit <prHeadSha>` → merged; PR merged manual → tick mendeteksi → merged; PR closed → cancelled.
16. Server restart saat `building` → blocked `session_interrupted`, worktree dipertahankan; restart saat `reviewing` dengan review pass/request_changes melanjutkan langkah yang benar tanpa duplikasi revision.
17. Retry blocked dengan resumeAction review/merge/build.
18. CLI via HTTP: project add local/github (fake gh), item add/list/show, settings set/unset, retry, cancel, cleanup; tidak ada command `item evidence`; `--json` shapes.
19. CLI offline: `--help`, setiap subcommand `--help`, `help <unknown>`, `--version`, `version --json`; tidak memerlukan server.
20. Preview argumen `gh`: body memakai `--body-file`, argumen berupa array, tidak ada interpolasi shell; tidak ada command project yang dijalankan; body PR tanpa path absolut.

### 23.3 Test dengan provider nyata (manual, tidak wajib CI)

- `CRISPY_TEST_REAL_PROVIDER=1` menjalankan smoke test dengan `agy acp` atau `omp acp` bila tersedia.
- Uji minimal: session start → prompt "reply with OK" → end turn.
- Jangan jalankan membuat PR nyata di CI. Gunakan repo sandbox manual.

### 23.4 Definition of Done test

- `bun install` sukses.
- `bun run typecheck` (atau `bunx tsc --noEmit`) sukses.
- `bun test` sukses.
- Semua command dan subcommand CLI menampilkan `--help`; `--version`/`version --json` benar.
- Tidak ada dependency `zod`; schema memakai `valibot`.
- Skenario minimal 1–20 di atas lulus dengan fake adapter.

---

## 24. Rencana implementasi

Kerjakan berurutan; jangan lompat ke autoMerge sebelum pipeline dan review stabil.

### Milestone 1 — Bootstrap monorepo

- Buat workspace Bun, package.json, tsconfig.
- Buat `packages/contracts` dengan **Valibot**: FactorySettings, ItemStage, Item, Session, runner protocol, MCP tool schemas. Jangan tambahkan Zod.
- Buat Prisma schema + migration awal.
- Buat CLI skeleton (`commander`) yang sudah memiliki `help` untuk root/semua subcommand dan `version`/`--version`.
- Buat `crispy serve` skeleton, config data dir.
- `crispy doctor` versi awal.

### Milestone 2 — Project & CLI API

- HTTP API + auth token + `server.json`.
- Project add local/github via `gh` dan runner inspect.
- Project settings, global settings, item add/list/show.
- Error codes dan output `--json`.
- Test CLI offline untuk `help`/`version` dan test `--help` semua subcommand.

### Milestone 3 — Runner, ACP, worktree, git

- Runner JSON-RPC stdio.
- `providers/acp` generic client + antigravity + omp.
- `worktree.ensure`, `git.snapshot`, `git.push`, `git.fetch`.
- Fake ACP provider tests.
- Session start/prompt/turnEnd/cancel.
- Unit test `git.snapshot` untuk `changedFiles` dan `no_changes`.

### Milestone 4 — Builder pipeline dan snapshot

- Item loop: queued/backlog/building.
- Prompt builder bug/feature/docs dan revisi.
- MCP endpoint + session token + tool builder (tanpa tool PR).
- `crispy_finish(done)` memanggil `git.snapshot`, menolak `no_changes`, pindah ke `reviewing`.
- Nudge, timeout, blocked.

### Milestone 5 — Reviewer pra-PR, publish, checks, merge

- Reviewer session dimulai setelah snapshot commit tersimpan, pada worktree detached `headSha`, sebelum PR ada.
- `crispy_submit_review` verdict `pass`/`request_changes`; request_changes kembali ke builder; pass membuka jalan publish.
- Publish server-side setelah pass: push, `gh pr create/edit`, PR body otomatis, idempotensi.
- Merge checks: protected paths, CI, review, mergeability; review check terikat `prHeadSha`; blocked/checks untuk head lama tidak dievaluasi saat head baru menunggu.
- Merge checks + revision loop; `ready`, autoMerge, manual merge detection, protected paths.
- Retry/cancel/cleanup.
- Recovery restart.

### Milestone 6 — Hardening dan dokumentasi

- Test skenario 1–20.
- Perbaiki error handling `gh`/provider.
- README quickstart, contoh CLI, docs/architecture.md bila perlu.
- Pastikan tidak ada secret di log/event/PR body; tidak ada Zod.

---

## 25. Definition of Done MVP

- Semua perintah CLI di bagian 7 berfungsi, setiap command/subcommand punya `--help`, dan `--version`/`version --json` berfungsi tanpa server.
- Project dari folder lokal dan GitHub clone bisa dibuat; non-GitHub remote ditolak.
- Item CLI masuk otomatis ke factory; klasifikasi heuristic/type override bekerja.
- Builder bug/feature/docs berjalan lewat ACP (`agy`/`omp`) dengan tool contract; tidak ada tool PR/merge.
- Tidak ada auto evidence, manifest evidence, direktori `evidence/`, `evidenceJson`, atau command `item evidence`; reviewer memeriksa diff Git langsung.
- Tidak ada `testCommand`/`evidenceCommand`; reviewer tidak pernah diblokir oleh hasil test.
- Reviewer independen berjalan **sebelum PR** pada commit `headSha`, verdict `pass`/`request_changes`, pass terikat `headSha`; `request_changes` mengembalikan ke builder.
- Server hanya push dan membuat/memperbarui PR setelah review `pass`; PR body otomatis memuat Summary/Request/Acceptance/Review tanpa log mentah/path absolut; tidak ada bagian `## Evidence` atau `## Test results`.
- Merge checks dan revisi loop bekerja; checks baru dievaluasi setelah `prHeadSha == headSha`; test adalah gate CI, bukan `test_results`.
- Default `autoMerge=false`: item berhenti di `ready`; merge manual terdeteksi.
- `autoMerge=true`: squash merge dengan `--match-head-commit`; protected paths selalu mencegah auto merge.
- Settings global/project/item dengan precedence benar; `protectedPaths`/`maxConcurrentSessions`/`maxActiveItems` tidak bisa dioverride item; tidak ada setting `testCommand`/`evidenceCommand`.
- Server/runner restart tidak merusak database; recovery sesuai 5.4.
- Semua test unit/integration lulus; tidak ada token di log; tidak ada dependency Zod.
- Dokumen ini dan README menjelaskan cara menjalankan dengan `agy` dan `omp`.
- Kode bersih, TypeScript strict, tanpa dependency melingkar.

---

## 26. Future extensions (di luar MVP)

- Auto evidence: manifest diff Git, direktori `evidence/`, dan command `item evidence`.
- Spec approval gate oleh manusia.
- Lessons/memory dari review.
- Scout / dark factory.
- Post-merge watch CI dan auto-revert.
- Budget token/biaya dan usage ledger.
- Remote runner / Docker sandbox / cloud runner.
- GitHub issue intake.
- Web UI/TUI.
- Multiple model/provider per role, model selection.
- Command test/evidence otomatis yang dapat dikonfigurasi di project (`testCommand`/`evidenceCommand`).
- Screenshot evidence otomatis bawaan.
- Upload artefak/screenshot evidence ke PR atau CI artifact storage.
- Manual evidence attachment oleh agent atau operator (jika auto evidence ditambahkan kembali).
- Evidence retention policy/cleanup otomatis.
- `gh` PR review comments integration.
- Per-item base branch.
- Auto-delete branch setelah merge.
