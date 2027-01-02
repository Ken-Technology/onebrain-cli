# One Brain on one machine

How to put One Brain on one Linux machine for your team, build it again from its backups, and prove a release. The short version is in the [README](../../README.md#put-it-on-a-server-for-your-team).

## Run your own server

A team's own One Brain on one Linux machine: Docker with Compose 2.22 or newer, 6 GB of memory (4 GB when a hosted model embeds, see below), 10 GB of free disk. Two ways to the same command. On a machine with nothing but Docker, copy [`deploy/selfhost/install.sh`](../../deploy/selfhost/install.sh) there and run it: it installs Node 22 when there is none, then passes its flags on.

```bash
./install.sh --domain brain.example.com --email you@example.com --team "Your team"
```

With Node 22.18 or newer:

```bash
npx @useonebrain/cli server up        # asks for what it does not know; --help lists the flags
```

- **The images are public,** at `ghcr.io/ken-technology`: no sign-in and no account. When a pull fails, the command says whether the version is missing or the network is in the way.
- **A team needs a domain** pointed at the machine, with ports 80 and 443 open: Caddy gets the certificate. Without `--domain` the server answers only on the machine itself, at `http://localhost:8787`.
- **Learning from sessions needs a model:** `--model <openai | anthropic | melious | https URL> --model-key <file | ->`. No flag takes a key itself, since others on the machine could read it. The monthly cap is 1 dollar a person and at least 5, worked out again each time `server up` runs with a model. A cap that a person chose, with `--cap` or as an admin later, stays. Without a model, only what agents save themselves is kept. With `melious` the server also gets `MODEL_ACCESS_RULES` and its two entries, the models measured to keep the [access rules](../measurements.md#access-rules-quality). For another provider none was measured: the check goes to the model that learns.
- **The recovery key is shown once**, or written with `--recovery-key-file <path>`. Keep it away from the server. It and the backups are enough to build the server again: every `server up` puts the server's secrets and settings beside the backups, in `onebrain-recovery.json`, sealed to that key.
- **Backups** go to a folder beside the server's files, or to `--backup <folder | s3://bucket>`. The folder comes to belong to the backup's own user (999). A backup on the same disk is lost with it: use a bucket, or copy it away.
- **Long texts:** the embedding model reads the first 1,024 tokens of a text (`EMBED_MAX_TOKENS`), about 4,000 characters, as its memory grows with the length. A longer memory is found by meaning on that part, and still by its words on all of it.
- **A machine with less than 6 GB:** `--embeddings <openai | melious | https URL> --embeddings-key <file | ->` has a hosted model make the vectors for search by meaning, and no model runs here. Measured under a minute of saves and searches, all services together then took 0.6 GB at most, against 2.7 GB with the model here, so a machine with 4 GB is enough. The text of every memory and every search then goes to that provider, on your key: One Brain does not count what that costs, and the monthly cap does not hold it. With `melious` recall was measured; with `openai` or another model it was not, so it asks for shared words as well and shows fewer memories (`UNLISTED_BAR` in `packages/domain/src/salience/recall.ts`). After a change of model the vectors are made again within a day; until then older memories are found by their words.
- **A larger machine makes search faster and holds more memories:** Postgres gets what the other services and 1 GB for the system leave, never more than half of the machine and 1 GB at least: 1.4 GB on a machine sold with 6 GB, 3.2 GB with 8, 7.8 GB with 16. The other services need no more on a larger one. `server up` works it out each time, so after the machine got more memory, run it again: Postgres starts again with its new share.
- **The search index for many memories** is built and renewed by the server itself ([The nearest memory at size](../measurements.md#the-nearest-memory-at-size)). When it lacks memory or disk for it, `server status` says so and what to do.
- **Everything is in `~/.onebrain-server`** (`--dir`), and the data in Docker volumes. Never delete that folder or the volumes: neither is worth anything without the other.

```bash
npx @useonebrain/cli server up --version <version>   # update; a failed migration puts the old version back
npx @useonebrain/cli server up --cap 20          # run it again to change only what a flag says
npx @useonebrain/cli server status               # each service, and how the backup goes
npx @useonebrain/cli server link                 # a new link to the admin page; --email <admin> when there are several
npx @useonebrain/cli server down                 # stop; the data stays
```

## What the team shares

A new server has an open folder `sessions`. Each person's sessions go there from the start, so the whole team can read them and what they teach. Nobody has to make a folder first.

- **To keep something private:** `onebrain private` in a folder keeps its sessions and saves to that person, and with `--never` nothing from it is sent. An [access rule](../architecture.md#who-may-see-what), which an admin writes, shows what it covers only to the people it names; while one is on, a session itself shows only to its person and the admins.
- **A viewer's sessions stay their own,** as a viewer may read the folder and not write there.
- **An admin changes it** on the admin page under Settings, "Folder for shared sessions". Left empty, or with a folder that does not exist, each person's sessions stay private. `onebrain admin folders create <name>` makes another folder. One that is renamed or moved stays the one for sessions.

## Build it again from the backups

On a machine with Docker, with the recovery key in a file (or `-` for standard input):

```bash
npx @useonebrain/cli server restore --from s3://bucket --recovery-key key.pem
npx @useonebrain/cli server restore --from /srv/backups --recovery-key key.pem --to "2026-12-25 10:15"   # as it was then, in UTC
npx @useonebrain/cli server restore --back   # run the server again that was here before the last restore
```

On a machine without Node, copy [`deploy/selfhost/install.sh`](../../deploy/selfhost/install.sh) there: with `restore` first it installs Node and runs the same command, with the same flags.

```bash
./install.sh restore --from s3://bucket --recovery-key key.pem
```

- It restores the newest copy and every change after it, starts the server and says up to which moment the data goes. A server that was cut off loses about its last minute. When the newest copy is broken, it takes the one before it. When the last piece of the changes is damaged, it says so, and what was saved after the moment it names is lost.
- **`--to` gives the server as it was at that moment**, also after earlier restores: what was saved before one of them, and left out by it, is still in the backups. The recovery bundle holds when each restore was.
- **Without `--to` it gives the newest state there is:** that of the server that was in use last. Each restore begins a new line in the stream of changes, and a restore with `--to` leaves out what came after that moment. When the backups hold changes that the restored server will not have, the restore says so before it begins and again at its end: which line they are on, from when to when, whether that line was only tried and left again with `--back`, and that `--line <number>` takes that one instead.
- **A backup that is behind the server it replaces is not restored without a word.** When the machine holds the server of these backups, and that one has changes which never reached them, or the backups are an older copy, the restore stops, starts the server again, and names the `--to` that goes on without those changes.
- **Point the domain at the new machine.** Device keys keep working, so nobody connects again. Web sessions and unused links end.
- **Stop the old server if it still runs.** Backups go on in the same place, and two servers must not write there. A server sends something every two minutes at the latest, also one that nobody uses, so the restore looks twice, 150 seconds apart, and refuses when something new came in. So does `server up` for a server that was stopped, when the backups hold changes of a server it does not know. A server of a version up to 0.3.0 that saves nothing in that time does not show, nor does one whose Postgres is down.
- **A bucket's keys** come from `AWS_*` or the `--s3-*` flags, as for `server up`. A folder has to be on the new machine: copy it whole, and it comes to belong to the backup's own user (999). Whoever runs the restore must be able to read its `onebrain-recovery.json`: `server up` leaves that open to everyone on the machine, and for a copy that is closed the restore names the command that opens it.
- **A machine that holds a server is refused.** With `--replace` the restored one runs in its place, and nothing of the old one is moved, changed or deleted. When that one is stopped and its files are not in the usual folder, name its folder with `--dir`: `--back` needs them. The restored server has its own files, in `restored-<time>` in the server's folder, and its own database, in a folder of that name in the volume `onebrain_pgdata`. So the disk must hold both: the restore looks at the free space before it stops anything. The old server runs until the copy is restored, and is stopped from then on.
- **One small file says which server this machine runs:** `server.json` in the volume `onebrain_pgdata`, which every `server` command reads. The restore writes it as its last step, once the restored database has answered and its old sessions and links have ended. A machine that was never restored has no such file: its server is the one that `server up` made.
- **`--back` runs the former server again**, with what it held when it stopped. What was saved since then stays in the other one, and the same command goes to that one again. If the restored server came from other backups and lacks something they hold, `--back` writes there that it is no longer in use, so the next restore from them takes the line from before it. Like a restore, it refuses while another server writes into the backups of the one it goes to, as after a restore of them on another machine. It waits those 150 seconds only when somebody else may write there, and the server that is here runs on meanwhile.
- **Nothing deletes the old server.** At its end the restore says where its files and its data are, how large the data is, and the one command that removes it. After `--back` that command would remove the server that runs: use it only for one that you no longer go back to. Databases of restores before that, which `--back` does not go to, are listed there with a command each, and again when the disk is too full for a restore.
- **When it fails, or is stopped with Ctrl-C or by a closed terminal,** the old server runs again and what the restore made is removed. A second Ctrl-C ends it at once. If only the start of the restored server fails, its data stays: `server up` starts it, and `--back` the old one.
- **When it is cut off** (killed, a power cut), run `server up`: it starts the old server, or the restored one if that last step was done. It says what an unfinished restore left, and so does `server status`. That is in nobody's way, and the next `server restore` removes it.
- **One run at a time changes the server.** While a restore works, `server up`, `down` and another `restore` refuse, whatever `--dir` they get: a machine has one server. The mark is in Docker, as empty volumes named `onebrain_run…`: do not remove them.

## Prove a release on an empty machine

Run it before each release of the npm packages and the server images, on two scratch VMs: Ubuntu 24.04 with Docker and nothing else on them, 6 GB of memory, 15 GB of free disk each, as the images take about 2.5 GB before the server asks for its own 10 GB. The script makes no VM and removes none.

```bash
scripts/selfhost-accept.sh root@203.0.113.7 root@203.0.113.8 --yes scratch-1 --yes scratch-2   # --yes: a server gets installed there
scripts/selfhost-accept.sh --local                                                             # no VM: two containers here
```

- **What it proves:** the empty machine is a server within 10 minutes, the images and the embedding model included. Alice, Bob and Carol join, with one access rule, one memory under it and one open. Then every container of the server is killed at once, and `install.sh restore` builds it again on the second machine from the backups and the recovery key. Bob and Carol then ask the same with the keys they had and get the same answers, and at most 5 minutes of saves are gone.
- **It deletes nothing on a VM.** That is why the restore needs a second empty one, and one target for both is refused. At the end both VMs hold a server, the killed one and the restored one, and after a step that failed they are as it left them, for you to look at. Only a `server restore` that fails may take back what it has just made itself on the second VM, and the backups it was given stay there. They are yours to destroy: the next run refuses them.
- **It prints each step** with its time and `pass` or `FAIL`, and ends with exit 1 at the first that fails, with the last lines of that step.
- **It tests the commit that is checked out:** it builds the two images and packs the command from it, so a change that is not committed is in none of them, and sends them over SSH. `--images <server> <postgres>` takes images that are in this machine's Docker already. They have to be for the kind of processor the VM has.
- **It refuses a machine that is not empty** before it changes anything: one with any container or volume, with `~/.onebrain-server`, or whose `hostname` is not one typed after `--yes`. Set `ONEBRAIN_ACCEPT_NEVER` to the names of machines it must never touch, with spaces between them and `*` for any text: those are refused whatever is typed. Whoever runs releases sets it where they run them: this repository holds no such names.
- **The rule's model** is the stand-in of the tests, which costs nothing and says what the script tells it. With the real ones, for a few calls: `--model melious --model-key key.txt`, as for `server up`.
- **`--local`** needs a Docker here that may start a privileged container. At the end it stops the two containers it started, and they go with their own data. The images it built stay in this Docker, named `ob-ac38-<number>`: they are yours to remove.
