# Pose Labeler Tool

A fast, single-purpose web app for reviewing and fixing model-generated 15-keypoint
YOLO-pose labels — multi-user, on a LAN. Replaces the `review_bad.py` / `dedup.py` /
`find_bad_labels.py` CLIs with a browser UI.

## Quick start

1. Install Docker (with the NVIDIA Container Toolkit if you want GPU inference).
2. Copy the config and point it at your datasets + models:
   ```
   cp .env.example .env
   # edit .env: DATASETS_ROOT, MODELS_DIR, APP_PORT
   # point MODELS_DIR at a directory of .pt files; it is shared across datasets
   ```
3. Check the port is free, then launch:
   ```
   python scripts/preflight.py
   docker compose up --build            # CPU
   docker compose -f docker-compose.yml -f docker-compose.gpu.yml up --build   # GPU
   ```
4. Open `http://localhost:8080` (or your `APP_PORT`), enter a username, pick a dataset
   and a queue, and click Start reviewing.

The backend auto-scans a dataset into the database the first time it is leased from. To
re-scan after adding images, POST `/api/scan`.

The containers start again after a crash or a reboot; `docker compose down` stops them.
Errors, including those of background jobs, are in `docker compose logs backend`.

## Config (`.env`)

| key | meaning |
|-----|---------|
| `DATASETS_ROOT` | host path to the *parent* directory holding one folder per dataset (each with its own `images/`, `labels/`, the list files) — mounted read-write |
| `MODELS_DIR` | host path to a directory of `.pt` model files, shared across all datasets — mounted read-write |
| `APP_PORT` | the single published host port (frontend); `127.0.0.1:8080` keeps it off the network |
| `HF_TOKEN` | a HuggingFace token; optional, but without it datasets with a `repo:` are neither downloaded nor synced. **Syncing needs a token with write access** to the dataset repos. With a read-only token downloads work and every sync fails |
| `PLT_SYNC_ENABLED` | default `true`; `false` turns sending changes back to the repos off for every dataset |
| `PLT_SYNC_DEBOUNCE_SECONDS` | default `60`; how old the oldest unsent change gets before an automatic sync |
| `PLT_SYNC_MAX_PENDING` | default `50`; this many unsent files are synced without waiting that long |
| `PLT_UID`, `PLT_GID` | default `0` (root); who owns the files the backend writes. Set both to your own (`id -u`, `id -g`), and `chown` what earlier runs left as root |

Changes to `.env` take effect with the next `docker compose up -d`. Without compose, any
field of `backend/config.example.yaml` can be set in `config.yaml` or as `PLT_<FIELD>`.

Postgres runs internally on the compose network and is never published. Data persists
in the `pgdata` volume.

An existing single-dataset database is migrated automatically at backend startup; its
rows are backfilled into a dataset named by `MIGRATE_DEFAULT_DATASET` (default
`"default"`). Set that variable in `.env` before first boot against an old database if
you want a better name for the upgraded dataset — under `docker compose` it is passed
into the container as `PLT_MIGRATE_DEFAULT_DATASET`; if you run the backend directly
without compose, set `PLT_MIGRATE_DEFAULT_DATASET` itself instead.

## Datasets

`datasets.yaml` (see `backend/datasets.example.yaml` for the format) is the catalog: it
lists known datasets and models, optionally with a `repo:` for ones fetchable from a
remote. Under `docker compose`, it lives at `DATASETS_ROOT/datasets.yaml` — inside the
mounted volume, so entries added through the UI's "+ Add repo" button survive a restart.
A folder dropped straight into `DATASETS_ROOT` is discovered automatically and shows up
in the setup screen even with no catalog entry. An entry in the catalog with no `repo:`
is local-only — it is expected to already exist under `DATASETS_ROOT` and is not fetched
from anywhere.

A repo is given as `owner/name`, or by pasting the address of its page. Adding one keeps
unknown keys of `datasets.yaml`, but not its comments. While the file cannot be read,
labeling goes on and no change is lost; syncing waits until it is repaired.

## Downloading a dataset

A catalogued dataset with a `repo:` that is not yet on disk shows a Download button on
the setup screen. Downloading runs as a background job: it reports percentage, bytes and
a falling ETA, and survives a page reload — reopen the app and it re-attaches to the
same job in progress. The dataset becomes selectable once the download completes.

If a download is interrupted, the row still shows a Download button — the dataset reads
"download incomplete" rather than "not downloaded" or the ready size — and clicking it
again resumes from where the transfer stopped rather than restarting from scratch.

A download fetches one commit of the repo and counts as complete only when every file of
that commit is on disk with the right content. It is refused for a dataset that is already
complete, and wherever it would overwrite work that was never sent.

## Syncing back

A dataset with a `repo:` writes back, too. Editing or dropping a label is a local
filesystem change first; the backend just remembers which files it owes the repo. Once
enough have piled up (`sync_max_pending`) or the oldest one has sat unsent for a while
(`sync_debounce_seconds`), it commits them automatically — no action needed. The setup
screen shows the count while it's waiting ("3 unsynced") with a **Sync now** button to
force the commit early instead of waiting out the debounce.

Only `images/` and `labels/` are ever committed. The per-installation review
bookkeeping — `reviewed_keep.txt`, `bad_labels.txt`, `model_labeled.txt` — stays local;
the real repo holds none of it, and pushing it would publish one reviewer's workflow.

A sync that fails says why on the setup screen and is repeated after a growing pause, up to
an hour; **Sync now** does not wait. A dataset whose `revision:` is a commit instead of a
branch is never synced.

### Diverged and unlinked datasets

Syncing stops, while labeling goes on and changes are kept, when the dataset and its repo
cannot be matched:

- **diverged**: somebody else pushed to the repo since the last sync;
- **unlinked**: the folder was not downloaded by this tool, so nobody knows which version of
  the repo it holds. This happens when a repo is added for an existing folder.

The button on the dataset's row (`POST /api/datasets/{name}/resolve`) gets out of both:

- Files nobody touched here get the repo's current version, and files deleted there are
  deleted here. In an unlinked folder only missing files are fetched.
- Work done here stays and goes out with the next sync, **replacing the repo's version**. For an
  unlinked folder that is every file that differs from the repo or is missing there.
- Files changed on both sides keep the version from here and are named in the result. What
  the other side had is still in the repo's history.

It can run while people are labeling, and be started again if it was interrupted.

## GPU vs CPU

- GPU: needs the NVIDIA Container Toolkit + the `docker-compose.gpu.yml` override. The
  image installs CUDA 12.8 torch wheels (Blackwell / RTX 50-series). The code
  auto-detects the GPU.
- CPU only: omit the GPU override and build the backend with the CPU torch index:
  `docker compose build --build-arg TORCH_INDEX=https://download.pytorch.org/whl/cpu`.
  Inference still works (slower; the search for disputed images in a large dataset takes a while).

## Working on a dataset

Setup asks for a dataset and a queue: all images, only those labelled by a model
(`model_labeled.txt`), or the ones somebody had a question about; by name, or disputed first.

- **Review** — keep, clear, drop or edit one image after the other. An image is open for one
  person at a time. After `lease_timeout` (180 s) without a sign of life it returns to the
  queue; you can still save it as long as nobody else has taken or reviewed it.
- **Next image** — while you work on one image, the next one is set aside for you, and its
  picture and prediction are fetched. If somebody else needs that image, they get it, and you
  get another one.
- **Undo** takes back your last action, puts labels, flags and list files back as they were,
  and opens the image again. Repeating it goes further back. It is refused once somebody
  else has changed or opened the image.
- **Not sure** (`q`) — leaves the image to others, with a comment if you like. Its labels stay as
  they are, and it waits in the queue "Questions" until somebody decides.
- **Disputed first** — a model goes through every image nobody has reviewed and compares its
  poses with the labels. The images where it disagrees most come first; people it does not see
  at all are at the very top, because such a label often sits on nothing. The result is also
  written to `bad_labels.txt`.
- **Gallery** — every image with its labels, by status, person, decision or name. Click one to
  open it, also a reviewed one; a dropped one can be restored.
- **Tools** and **Dedup** — find near-duplicate frames in a background job, then go through the
  pairs side by side: delete one (soft, to the dataset's `.trash/`) or keep both. A pair
  somebody opened and left returns after the same `lease_timeout`; pairs already decided are not
  offered again. One job of a kind per dataset at a time, and any job can be canceled.

## Suggestions

Choose a model above the picture, at any time. The picture still shows one set of labels: the
ones in the file. The model only shows what it would change, dashed and in magenta:

- **A point it would move** — a line from the point to a diamond. It has to be off by more than
  10% of the person's size; points the model is not sure of are left out.
- **A different pose** (more than 5 points) — only a note in the list, if the model is at least
  50% sure. Hold `m` to see the model's pose in place of the labels.
- **Somebody who is not in the labels** — a pale dashed skeleton, if the model is at least 50%
  sure.
- **Somebody the model does not see** — only a note in the list.

`p` takes the suggestion for one person, `Shift`+`p` all of them, a click on a diamond just that
point. This opens the editor with the change made; nothing is saved before `Enter`. `k` keeps the
labels as they are, whatever the model says. A point you have moved yourself is not argued with.

## Second looks

"Quality" can give a share of the reviewed images to a second person, as they were before the
first decision. It is off by default. Tell the people who work on the dataset that this happens:
the image looks like any other. The second answer never changes a file. If the two answers
differ (somebody is missing in one of them, or a point is off by more than 10% of the person's
size), the image waits in "Quality" for somebody to settle it: keep the first answer, take the
second, or edit the image. The same screen shows which points people disagree on, and how much
of whose work was corrected later.

## The box

The box says where the person is. It is stored and trained on as it is, and not derived from
the points on every save.

- Points marked visible or occluded count for the box, points marked absent (`v=0`) never do.
- Moving a point moves only the sides of the box that were fitted to the points (to within
  1% of its size). The other sides stay, unless the point would end up outside.
- Marking a point absent does not change the box. Marking it present widens the box if needed.
- Moving a person moves the box along, and stops at the edge of the image.
- A new person's box is fitted to its points plus a 2% margin, at least 8 px per side.
- Edges and corners of the selected person's box can be dragged; `b` fits it to the points again.

## Keyboard

Keys work in any keyboard layout, and a held key counts once. `?` shows this list in the app.

| Review | |
|---|---|
| `k` / `c` / `d` | keep / clear (nobody to label) / drop (to the trash) |
| `e` | edit |
| `q` | not sure: leave it to others, with a comment |
| `u` or `Ctrl+Z` | undo the last action and open its image again |
| `v`, `←` `→` | view: suggestions, labels only, picture only |

| Review and editor | |
|---|---|
| `p` / `Shift+P` | take the suggestion for one person / everything the model suggests |
| hold `m` | the model's poses in place of the labels |
| `Tab` / `Shift+Tab` | next / previous person |
| `z` / `0` | zoom in on the person / full picture; wheel and drag work too |
| `h` | point names |

| Editor | |
|---|---|
| `Enter` / `Esc` | save and go on / end adding, then leave |
| `Ctrl+Z` / `Ctrl+Shift+Z` | undo / redo |
| `v` | suggestions on or off |
| drag, `Shift`+drag, `Space`+drag | move a point or a side of the box / the person / the picture |
| right-click, or `1` `2` `3` | point is visible, occluded, absent |
| `[` `]`, arrows | previous, next point; nudge it by 1 px, with `Shift` by 5 |
| `n`, `s`, `Backspace` | new person point by point; skip a point; go one back |
| `x` | delete the person |
| `f` / `b` | swap left and right / fit the box to the points |

| Disputes | |
|---|---|
| `1` / `2` | keep the first answer / take the second |
| `e` | edit the image instead |
| `→` / `←` | skip / back to the one skipped |
| `u` | undo the last decision |

| Duplicates | |
|---|---|
| `d` / `a` | delete the duplicate / the other copy |
| `k` | keep both |
| hold `Space` | swap the two pictures in place, to see what differs |

## Notes

- The backend runs a single uvicorn worker by design (serialized filesystem writes + a
  single GPU job worker). Do not scale it with `--workers`.
- Drops and dedup-deletes are soft (moved to each dataset's `.trash/`), not unlinked.
- Stems are integer-sortable timestamp strings; the label format is YOLO-pose
  (`0 cx cy w h x1 y1 v1 … x15 y15 v15`, normalized).
- Saving an edit writes the people nobody touched back byte for byte, and a changed one keeps
  its class. Coordinates outside the image are clamped to it: a trainer drops the whole
  image for one of them.
- Rows with 50 columns, or 5 (a box without points), are read too. Any other row cannot be
  shown: the image names it, and saving an edit removes it.
- Labels, list files, `datasets.yaml` and `.plt-sync.json` (the commit a dataset was last
  matched with) are replaced as a whole, so a crash or a full disk leaves the old version.

## Development

- Backend: `cd backend; python -m venv .venv; .venv/bin/python -m pip install -r requirements.txt`; tests need Postgres (`docker run -d -e POSTGRES_USER=plt -e POSTGRES_PASSWORD=plt -e POSTGRES_DB=plt_test -p 6666:5432 postgres:16`) then `.venv/bin/python -m pytest`.
- Frontend: `cd frontend; npm install; npm test; npm run dev` (proxies `/api` to `http://localhost:8080`).
