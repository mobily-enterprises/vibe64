# Deploy an application through the deploy engine

The deploy engine, `@local/vibe64-deploy`, turns a project's Stack into what
runs at a provider. It runs only in Vibe64's editor, which gives it the
provider's credential, the place of its record and the prices it shows; it
depends on no editor or JSKIT package and knows no host. Its providers are
mobilynet, Google Cloud and AWS.

## Sources

- Main: `packages/vibe64-deploy/src/index.js`
- `packages/vibe64-deploy/src/needs.js`
- `packages/vibe64-deploy/src/needsOfStack.js`
- `packages/vibe64-deploy/src/builds.js`
- `packages/vibe64-deploy/src/package.js`
- `packages/vibe64-deploy/src/image.js`
- `packages/vibe64-deploy/src/plan.js`
- `packages/vibe64-deploy/src/steps.js`
- `packages/vibe64-deploy/src/lease.js`
- `packages/vibe64-deploy/src/failures.js`
- `packages/vibe64-deploy/src/serviceValues.js`
- `packages/vibe64-deploy/src/secrets.js`
- `packages/vibe64-deploy/src/deploySecrets.js`
- `packages/vibe64-deploy/src/address.js`
- `packages/vibe64-deploy/src/lastRun.js`
- `packages/vibe64-deploy/src/stop.js`
- `packages/vibe64-deploy/src/offline.js`
- `packages/vibe64-deploy/src/instances.js`
- `packages/vibe64-deploy/src/domain.js`
- `packages/vibe64-deploy/src/report.js`
- `packages/vibe64-deploy/src/migrations.js`
- `packages/vibe64-deploy/src/record.js`
- `packages/vibe64-deploy/src/signedRelease.js`
- `packages/vibe64-deploy/src/sources.js`
- `packages/vibe64-deploy/src/probe.js`
- `packages/vibe64-deploy/src/probeRunner.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/probeTask.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/standIn/shares.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/declaration.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/index.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/client.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/refusalReasons.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/routableLookup.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/approvals.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/standIn.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/prebuilt.js`
- `packages/vibe64-deploy/src/adapters/mobilynet/secrets.js`
- `packages/vibe64-deploy/src/adapters/google/index.js`
- `packages/vibe64-deploy/src/adapters/google/base.js`
- `packages/vibe64-deploy/src/adapters/google/releases.js`
- `packages/vibe64-deploy/src/adapters/google/resources.js`
- `packages/vibe64-deploy/src/adapters/google/frontends.js`
- `packages/vibe64-deploy/src/adapters/google/services.js`
- `packages/vibe64-deploy/src/adapters/google/machine.js`
- `packages/vibe64-deploy/src/adapters/google/names.js`
- `packages/vibe64-deploy/src/adapters/google/secrets.js`
- `packages/vibe64-deploy/src/adapters/google/prices.js`
- `packages/vibe64-deploy/src/adapters/google/client.js`
- `packages/vibe64-deploy/src/adapters/google/standIn.js`
- `packages/vibe64-deploy/src/adapters/aws/index.js`
- `packages/vibe64-deploy/src/adapters/aws/context.js`
- `packages/vibe64-deploy/src/adapters/aws/base.js`
- `packages/vibe64-deploy/src/adapters/aws/build.js`
- `packages/vibe64-deploy/src/adapters/aws/domain.js`
- `packages/vibe64-deploy/src/adapters/aws/resources.js`
- `packages/vibe64-deploy/src/adapters/aws/services.js`
- `packages/vibe64-deploy/src/adapters/aws/machine.js`
- `packages/vibe64-deploy/src/adapters/aws/machine.sh`
- `packages/vibe64-deploy/src/adapters/aws/secrets.js`
- `packages/vibe64-deploy/src/adapters/aws/offer.js`
- `packages/vibe64-deploy/src/adapters/aws/client.js`
- `packages/vibe64-deploy/src/adapters/aws/sigv4.js`
- `packages/vibe64-deploy/src/adapters/aws/xml.js`
- `packages/vibe64-deploy/src/adapters/aws/standIn.js`

## Public contract

- `needsOfStack()` reads what a project needs at a provider from its saved
  commit's Stack alone; a Stack that doesn't say enough is refused, naming the
  fix in `genesis/stack.md`.
- `planOf()` answers the Plan from the needs, the record and what the provider
  reports now: each service and resource with its verb, its drift, the quote at
  the provider's list prices, the quotas it would pass and its hash. It changes
  nothing at the provider.
- `deploy()` carries a Plan out one step at a time, under the deployment's lease
  where the adapter takes leases, keeping the record after each step and saying
  what it does through the caller's `report`. `takeOffline()` takes the services
  down and `deleteResource()` deletes a disconnected resource, each its own call;
  `setInstances()` and `moveDomain()` change a running App Service's count and
  domain (with the domain's other names) at its provider at once.
- Each adapter's `secretsOf()` answers Production's secrets held by its
  provider (Production's secrets at the provider): names and revisions listed,
  one value read where the host may show it, set and removed. `deploy()` given
  `secrets` gives each service references to its own of them, never a value
  and never another service's.
- `createRecordStore()`, `newRecord()`, `labelsFor()` and `rebuildFromLabels()`
  are the record of what a deployment made, a file written against the revision
  it read. Everything the engine makes carries the deployment's labels
  (`vibe64-deployment`, `vibe64-app`, `vibe64-environment`, `vibe64-item`) at
  its provider, under the provider's own name for them (mobilynet's and AWS's
  tags, Google's labels), so a lost record is made again from them.
- Guarantees: the engine acts only on things its record holds or that carry its
  labels. A Google Cloud project may hold things Vibe64 didn't make and other
  deployments' things, so `createGoogleAdapter()` takes the record's
  deployment (`{ id, app, environment }`, as AWS's adapter does): made without
  one it only reads (the offer and the inventory), and every change (making,
  resizing, linking, unlinking or deleting a resource, a domain, an upload, a
  release, a service's making, settings, change or deletion, and Production's
  secrets) refuses ("This Google Cloud adapter reads only: …"); made with one,
  deleting, resizing or changing a resource or service checks its labels first
  (`isOwn` in `adapters/google/resources.js`) and leaves one labelled as no
  deployment's or another's as it is ("… isn't labelled as this deployment's, so
  Vibe64 leaves it alone.", `google_not_ours`), and nothing is made labelled as
  another deployment's. `createRecordStore()` keeps each project's record one
  folder below its root and refuses a project named `.` or `..`; a Deploy never deletes or makes again a thing that holds data; a
  provider's refusal fails the step with the provider's reason, written
  "<step> failed: <reason>", and what may answer later is asked again. A
  mobilynet refusal's reason names each attribute it refused and why, from its
  `fieldErrors` and a schema check's `violations`, each field quoted
  (“size” …) so a log redactor never blanks a reason as a secret's value
  (`adapters/mobilynet/refusalReasons.js`); real secret values stay masked. Each adapter (`createMobilynetAdapter()`,
  `createGoogleAdapter()`, `createAwsAdapter()`) answers the same calls.

## Needs

`needsOfStack()` reads the needs from the saved commit's Stack alone, as public
Vibe64's Genesis boundary inspected its Deployment section
(`vibe64.application-deployment.v2`) and `## Resources`: each service (public
or internal, how it is reached, its instance range and Production's starting
count, its smallest machine, the services it reaches under which setting, its
own settings and sandbox allowances), each resource with the settings its
bindings name, the generated secrets and the setup code. Every service uses
every resource. A Stack that doesn't say enough is refused, naming the fix in
`genesis/stack.md` and, for a grammar refusal, its line in the section. The
Genesis boundary's result names the section's `### Resource` entries
`deploymentResources`, since the inspection's `resources` already names
`## Resources`.

A Deployment whose `- Production: managed by` line says who deploys
Production instead ([application deployment](../projects/application-deployment.md))
is refused before anything else, `production_managed_elsewhere`, naming that
manager and its address; the problem carries them as `managedBy: { name, url }`,
read from the Stack at each inspection, so a host's page shows them and links
there without keeping a copy. The engine never deploys such a project, whatever
else its Deployment says. A Deployment whose `- Signed release` line releases
Production as a signed release is refused next, `production_signed_release`,
the problem carrying `signedRelease: { name }`: no Plan makes App Services for
it (A signed release, below).

## The package

The saved commit is packed once (`packArchive`), with the shared build script
`vibe64-app/build.sh`, the profile `vibe64-app/profile`, and one
`vibe64-app/serve-<service>.sh` (and `migrate-<service>.sh`) per service; a
commit that already has Vibe64's own files is refused.

Services built from one source build once. Every service builds from the one
archive, so the needs say which services share a build (`builtWith`,
`buildLeadsOf` in `builds.js`): services whose health path and sandbox
allowances are the same, since mobilynet keeps one health check and one set of
machine features per release. A build's lead is its public service, else its
first in the Stack's order. A build is one app at mobilynet, named after its
lead, `<app>-<lead>` (at most 32 characters), whose upload is the archive with
its `mobilynet.json` added at its root (`servicePackages`, `serviceUpload`); a
service alone in its build is its own lead, so its app keeps the name it always
had. mobilynet builds a release once per project, app and upload, and a release
by version (`{ version }`) builds nothing, so the first service of a build a
Deploy hands a release uploads it and every other one of that build is handed
the same version (`shareRelease`, `sharedVersionOf`): one upload and one build
for a two-service app, where before 25 Nov it uploaded the same commit under
two apps and mobilynet built it twice (an output may bake its app's run path,
so mobilynet never shares a build between apps). A shared build's declaration
takes every service's packages and settings (a setting is secret where any
service's is, required only where every service requires it, and the engine
still checks each service's own) and declares one service, `app`, whose
command `vibe64-app/serve.sh` runs the instance's own serve script by
`$V64_SERVICE`, which the engine brings each App Service of a shared build with
its `- Setting` lines (its own settings, `settingValues`' `own`, from
`serviceValues.js`), and one migrate task alike (`vibe64-app/migrate.sh`); an
unknown or missing `V64_SERVICE` stops the instance, naming it. What stays each service's own is its App Service's:
exposure, reach, size, count, settings and connections. Services whose health
paths or sandbox allowances differ are separate builds, each its own app, as
before. Each declaration requires the base's packages, the runtime's, the
shared Packages and its services' own, each once and at most 200, counted per build, so services built together
count together (`vibe64_app_package_packages_invalid`, naming them). A runtime's packages are its pack's, which the
Stack's id names (`runtimePacksOf`, for the check and the build alike: `nodejs` is `node26`, and a pack's own name in
`- Runtimes:` is refused, `vibe64_app_package_runtime_unsupported`), from `RUNTIME_PACKAGES` (`postgresql`
gives PostgreSQL 18's tools, `postgresql_18`, the major of the only PostgreSQL
mobilynet's catalogue runs, since `pg_dump` refuses a newer server and
`pg_restore` a newer dump); declares the machine features its sandbox allowances need, a
need for every resource, and the settings the Stack names for that service
(`stackSettingsPerService`; a shared build's, those of all its services), with their types and required flags: Production's
own and the generated secrets every service, the setup code the public one, and
each Reaches setting the service that reaches. A Production Env entry is never
declared. Beside them the release gives some settings itself
(`releaseSettings.js`): the Stack's Environment defaults and, for Node, `NODE_ENV`
(`production`), each a setting with a `default`, which a value the service is
given overrides; the instance facts, each with a `value`:
`V64_INSTANCE_ID` (`{ "mobilynet": "hostname" }`), `V64_PRIVATE_ADDRESS`
(`privateAddress`), `V64_INSTANCE_URL` (`internalUrl`, for a build with a
service reached at each instance) and `V64_WORK_DIR` (`/srv/<login>`); and, in a
build of one service, its `- Setting` lines as values. mobilynet gives an
instance its `internalUrl` only from the port its release's service declares,
so `appPackage` refuses a service reached at each instance with no port
(`vibe64_production_instance_address_missing`, naming the port) rather than
let it start with no address; `servicePackages` gives every service port 3000. Each need names the
settings its link fills (`needs.js` `declarationNeeds`): the resource's bindings,
each semantic the field of its name (`needFieldOf`; a database's `username` is
its `user`, its `url` the interface's derived `url`, which mobilynet makes from
the other fields, each part percent-encoded). A bucket's `driver` is no field of
a link, so the release fixes it at `s3`. A resource whose bindings name no field
a link fills (a bucket bound by its driver alone) is refused before anything is
made (`vibe64_app_package_need_unnamed`), as mobilynet refuses a need naming no
setting. Each service is given its declared settings and each Production Env
entry the services it names (the public one when it names none;
`settingsPerService`); mobilynet takes an entry no release declares in a
settings replace, as a plain setting or a secret (decided 19 Nov). mobilynet's
limits are the adapter's own (`declaration.js`). mobilynet gives every process
of an app (a service, a release task, a run) the names composed for the release
it runs as its environment, through its base's `mobilynet-env` (its
docs/stages/app-environment.md, design C): the service's own values, the
release's defaults (where the service gives none) and values, and the names its
needs' links fill, each once. An App Service's instances get at most as many as
its region says now (`GET /v1/regions`, `serviceSettingsMax`: 199 where every
host of the region runs agent 2.9.0 or later, 49 while one runs an earlier
agent). The adapter reads it at each ask (`serviceSettingsMax()`; 49,
`SERVICE_SETTINGS_FALLBACK`, where mobilynet doesn't say), and the editor passes
it to `servicePackagesProblem` and `servicePackages` as `settingsMax` (49 when
not given). The engine counts what mobilynet composes, from the release it makes
(`releaseSettingsProblem`): the names a Deploy sends a service, each once (a
generated secret or the setup code the Production Env holds too is one), with
what it brings a service of a shared build (`V64_SERVICE` and its `- Setting`
lines); the release's defaults and values the service doesn't give itself; and
the names its needs fill. A link's fields no need names reach no one, so they
no longer count. A release declares at most 100 settings with its needs' names
(`vibe64_app_package_too_many_settings`). No name a service is given, a release
declares or a need fills may be one mobilynet gives every process itself
(`PATH`, `HOME`, `LANG`, `GIT_CONFIG_COUNT`, `CREDENTIALS_DIRECTORY`, the
`MOBILYNET_` names it sets and any starting `GIT_CONFIG_KEY_` or
`GIT_CONFIG_VALUE_`, `runtimeSets`), one bash holds read-only (`UID`, `EUID`,
`PPID`, `SHELLOPTS`, `BASHOPTS`, `BASH_VERSINFO`, `shellReadOnly`), or one that
isn't a setting's name (a letter, then up to 63 letters, digits and
underscores), each in `settingNames.js`.
An Env entry that holds no value (a secret not set, `valuePresent: false`) is
given to no service, so it is neither sent, counted nor checked against
mobilynet's names. It may count one name it doesn't send, the setup code once
the first account removed it from the Env, since a first Deploy makes and
sends it.
`servicePackagesProblem` refuses each before anything
is made, naming the service, the setting or the count, and the fix
(`vibe64_production_setting_reserved`: another name in the Production Env, or
in genesis/stack.md where the Stack names it; `vibe64_production_too_many_settings`),
which the editor's Plan shows. It reads the needs (`{ needs }`, `needsOfStack`'s)
and the Environment defaults (`{ defaults }`), and throws a TypeError naming the
fix when called without the needs. `V64_*` names are Vibe64's own: mobilynet leaves
them open, and `envEntryProblem` keeps them out of the Production Env. So a release is made
of the code and the Stack alone (`releaseDigest`), and adding, changing or
removing a Production Env entry is a settings change of the release a service
runs, never a new release or build: until 19 Nov every entry was declared, and
adding one made mobilynet build the same code again (about four minutes for a
production web service, for one name).

Each declaration's build cache (`build.cache`) is its runtime's folder (Node's
`~/.npm`) and the Deployment's `- Kept between builds:`, each once
(`buildCacheOf`), at most the 10 mobilynet keeps: more is refused before
anything is made (`vibe64_app_package_build_cache_invalid`, naming the
runtime's and the fix). mobilynet's build VM starts with an empty home, puts
back what the project's last build of that app left in those folders before the
build command and keeps them again after it, at most 4 GiB in all (its
`mobilynet-build-run` cache-restore and cache-save). So a Prepare that installs
each pinned tool into a store in the home and links it into the release
downloads nothing on the next build with the same pins: a two-service app's
822 MiB tools store (in its home's `~/.cache`) was downloaded again by every
build, 81 s of its 101 s command on 24 Nov 2026, because only `~/.npm` was
kept. What a step reuses there is the step's to check by the version or hash it
pins; mobilynet puts back only that project's app's own last cache.
`deployBuildCache.unit.test.js` runs an app's builds as mobilynet's build VM
does, its cache restored and saved by the runner's tar commands, and counts a
local server's downloads: the same pins download nothing the second time, a
changed pin once, and without the line every build downloads.

A Deployment's `- Machine setup:` script is each declaration's `build.setup`.
The saved commit's file is checked as mobilynet checks a release's setup script,
from the packed archive itself (`machineSetupOf`): there, a regular file (not a
link or a folder), 1 byte to 64 KiB of UTF-8 text without NUL. `packArchive`
then adds it again at the archive's root, byte for byte, as
`vibe64-machine-setup.sh` (`MACHINE_SETUP_FILE`), the plain root name
`build.setup` takes. A refusal comes before anything is sent, naming the script
and the fix (`vibe64_production_machine_setup_invalid`; a commit with its own
`vibe64-machine-setup.sh` is `vibe64_production_machine_setup_taken`). mobilynet
runs the script once per setup layer, as root in the build VM before the build's
command, with the service's packages on `PATH`, the internet and nothing else.
What it writes to `/opt`, `/usr` and `/etc` becomes a read-only layer under
every machine of that service's release. A layer is the project's, base's,
packages' and script's, so each service (whose packages may differ) builds its
layer once and reuses it while those stay the same; a pin change in the script's
text builds a new one. So pinned tools leave the build's output: one real
project's output was 2,452 MiB, 1,647 MiB of it tool downloads fetched,
stored and copied onto the server at every Deploy. mobilynet refuses a
declaration whose `build.setup` names no such root file (`422`,
`declaration.build.setup`), so a script is never left out silently; its stand-in
checks it the same way. `deployMachineSetup.unit.test.js` packs a commit,
uploads each service's release to the stand-in and refuses each kind of script
no host could run.

The build script runs Prepare then Build. For the python runtime each
declaration also requires `gcc-unwrapped^lib` and `zlib`, its build block takes
`patchelf`, and the build's last step (`PYTHON_LIBRARY_LINES`) adds those
packages' library folders,
`/nix/var/mobilynet/packages/gcc-unwrapped^lib/lib` and
`/nix/var/mobilynet/packages/zlib/lib`, to the RUNPATH of each shared object in
the release that needs `libstdc++.so.6`, `libgcc_s.so.1` or `libz.so.1`: the
native modules of pip's manylinux wheels, such as numpy's, pandas' and scipy's,
which python313's loader finds nowhere else. Those paths are the machine's and
the same in the build VM, so a venv built in `/home/build/src` loads them from
the app's folder, `/nix/var/mobilynet/apps/<app>`, and nothing goes into the
environment. A copy of the interpreter made to load them would not survive the
move, since a venv links to its interpreter by the build's path; the venv's
console scripts keep that path in their first line too, so a Serve starts one
as `.venv/bin/python -m <module>`. `deployMobilynetPythonNativeLibs.integration.test.js`
builds such an app's upload as mobilynet's build runner does, runs it from
another folder with the build gone, and needs mobilynet's packages and a folder
of pinned wheels (`tests/fixtures/python-native-wheels.txt`), skipping without
them. No configured run names that folder
(`VIBE64_LANGUAGE_RUNTIME_TEST_ROOT`), so every ordinary run skips it and a
host that has both runs it as its own file; until then the RUNPATH step is held
only by `deployMobilynetDeclaration.unit.test.js`'s stand-in `patchelf`.

No script of a release reads or sets a setting: each process already has them
as its environment. Each serve script changes to the Stack's folder and runs
Serve (`set -euo pipefail`, the `cd`, the command), and no serve script
migrates. The release's profile (`"profile": "vibe64-app/profile"`), which bash
reads before each of the app's own processes, makes the folder
`AUTH_LOCAL_STORE_DIR` names, as the app's folder is read-only. A release has no
`start`. `check` is `curl` asking the health path, as root, a program on the
machine's PATH, so no root step runs a file of the app's.

Migrate is each release's `migrate` task, mobilynet's release task (its
`docs/stages/release-tasks.md`, main `17340a6a`): the declaration's
`tasks.migrate` is `{ command }` alone, `bash vibe64-app/migrate-<service>.sh`
(`migrate.sh` in a shared build), and a refresh asked for it runs it once, after
its build passed and before any instance starts, on a temporary instance of the
new release, as the app's login with the app's environment (the new release's
names, its links' among them), within the start step's 280 seconds, its output
the task's instance's logs. The script changes to the Stack's folder and runs
Migrate. An app with no Migrate step has no task. Because no serve script
migrates, an instance of any version can start on a database a later release
migrated; on 23 Nov an instance of the version before restarted with new
settings, migrated as it started, and knex refused a database holding
migrations its code lacked, which failed that service's settings and the Deploy.
Since then a release brings its service's settings (4), so no instance of the
version before restarts for a Deploy's settings at all.

`V64_WORK_DIR` is `/srv/<login>`, the work area mobilynet makes for each
declared login on the machine's data disk (owned by the login, mounted without
`noexec`, gone with the instance), not a declared `work: true` data path:
mobilynet makes every data path root's. This is the decided choice; no owner
field on mobilynet's data paths is needed.

## The image

A provider that runs containers gets the release as an OCI image per service,
built at the provider by its own build service from the service's upload, with
no Vibe64 credential in the build. `imagePackages()` is the container twin of
mobilynet's `servicePackages()`: the same archive and build script, and a serve
script per service that reads every setting from the container's environment
(each resource's fields as `V64_<RESOURCE>_<FIELD>`, which the image's own
script maps to the app's bound names, `image.js` `bindingExportLines`, a URL
built with jq, which the image's packages add), takes the instance facts
the runtime gives (a service reached at each instance stops without
`V64_INSTANCE_URL`), then migrates and serves on port 3000. Its declaration per
service names the image's packages (the same nixpkgs attribute names mobilynet
declares), port, health path, machine features, the resources it needs and its
settings. `imageUpload()` adds `vibe64-app/Containerfile` to the archive: Nix's
image, the packages from one nixpkgs commit the editor names (never a branch),
the release, the shared build, then the serve script as a user of its own.
Each image build starts empty, so the Deployment's `- Kept between builds:`
keeps nothing there. A Deployment's `- Machine setup:` script, which the
archive carries at its root, is copied in and run as root after the packages and
before the release (`bash -e` unless its first line names its interpreter, as
on mobilynet), so the image's layer of what it installed is reused while the
script and the packages stay the same. Nix's image has no `apt-get`, so a script
that needs it fails the image's build there.

Images are still one per service, built per upload: each service's
Containerfile names its own packages and serve script, so two services of one
source upload two images, and Google Cloud's and AWS's adapters read each
service's health path, reach and machine features from its own declaration and
upload in their own `releaseService`. One image per build, as mobilynet's one
app per build, is not built for them yet ([vibe64#63](https://github.com/mobily-enterprises/vibe64/issues/63)).

## The Plan

`planOf()` compares the needs (the desired state), the record (what Vibe64
made) and what the provider reports now, read first through the adapter's
`inventory()`. Each service is offered the instance sizes that meet its
`- Needs at least`, cheapest first, and is refused
`production_size_unavailable` when none does. Each item gets a verb: new, kept,
changed (with each change), replaced (a service whose exposure changed, or
whose App Service runs another app than its build's: below),
removed (a service the Stack dropped), disconnected (a resource the Stack
dropped: unlinked, kept with its data, still priced) or missing (gone at the
provider; a missing resource stops the Deploy). A resource whose kind changed
is refused with the fix: keep the old name and declare a new one. Drift (a size
changed at the provider by hand) is listed per difference and must be decided,
keep the provider's value or put the recorded one back. Things of the provider
project that are not this deployment's are listed and left alone, never priced.
The quote's lines are at list price; the hash covers the needs, the choices in
effect, the decisions, the items, the lines and a digest of the observed state,
so a Deploy held to a plan read before anything moved is refused.

An App Service's count is a running setting, not part of a Deploy (see
[An App Service's count](#an-app-services-count)). A service the Deploy makes
(new, or gone at the provider) starts with the count chosen for it
(`choices.services.<id>.instances`, within the Stack's `- Instances:` range,
else `production_choice_invalid`) or the Stack's `- Production:`. A service the
provider runs keeps the count it runs there, whatever set it: the Plan shows it
in `services[].instances.live` (null for a service the Deploy makes), prices
it and counts it as used against the quotas, puts it in its choices in effect
so the quote adds up, and never changes it. A count asked for such a service
that differs from it is refused `production_instances_running` ("computers
runs 4 instances at mobilynet: a Deploy leaves the count of an App Service that
runs as it is. Set its instances to change it."), and a count set there beyond
the Stack's range is the provider's: shown, never refused by the Plan. A count
differs from the record by no drift and needs no decision. A service made
again because its exposure changed starts with the count it ran. The live count
is in the observed digest and the quote, so a count that moved between reading
the Plan and confirming the Deploy refuses the Deploy as a stale plan, like any
other move.

Where the offer says the provider project's quotas (`quota.quotas`: each
quota's unit, limit and use, and `quota.counts`: which of them a service's
instance and a resource's machine count against), the Plan's `quota` lists what
the Deploy adds to each, and each it would pass is the problem
`production_quota_short`, naming the quota, its limit, its use, what the Deploy
needs and how much more than is left, so a Deploy that wouldn't fit stops
before anything is made. A Deploy makes and grows things before it shrinks or
deletes any, so it adds each item's growth and is credited nothing for what it
shrinks or removes. mobilynet's offer reads the project's quotas
(`GET /v1/projects/{id}/quotas`): an App Service counts its instances' vCPUs and
memory, a hosted service its machine, vCPUs, memory and data disk. An offer
that says its quotas aren't checked (`quota.unchecked`: Google Cloud's and
AWS's, whose quotas no one call answers with their use), or says nothing, gives
`{ checked: false, words }`, and a quota passed stops the Deploy at the step
that needs more, with the provider's reason. The hash leaves the quotas out:
their use moves with the rest of the provider project, and the Deploy counts
them again as it starts.

The adapter's offer always gives its title, currency, service `sizes`, the load
balancer's price and each resource kind's sizes. Three fields are optional, for
a provider that runs some services or kinds differently; an offer without them
(mobilynet's) plans exactly as before:

- `machineSizes`: the whole machines offered to a service with a sandbox
  allowance or reached at each instance, where the provider runs those apart
  from the rest. Such a service is offered these, and priced from them, in
  place of `sizes`; a size from the other list is refused like any choice.
- `resources[kind].title`: the product a resource kind is at the provider
  (such as its database engine and version), carried into the Plan's resource
  so the owner reads what will run.
- `unsupported[kind]`: the provider's reason for a resource kind it runs none
  of, added to the `production_resource_unsupported` refusal.

In the inventory, a service may report `internalUrl`, the address other
services reach it at when that is not `http://<internalName>:<port>`; each
Reaches setting is then that address.

A service may report its `app` too (mobilynet's inventory does). An App
Service's app is fixed when it is made, so a recorded service whose `app` is
not its build's (a Production made when each service was its own app, before 25
Nov, or one whose build's services changed) is planned `replaced`, its change
`app` from the one it runs to its build's, with a note in words: a new App
Service of its build's app is made beside it, with its settings, size and
count; the one that runs keeps serving until the new one is healthy and the
services that reach it reach the new one, then it is deleted; it holds no data.
A public service is always its build's lead, so its App Service, routes and
domain stay; in a two-service app only the internal service is made again.
While the old one waits to go, the record names it (`replaces`), so the Plan
counts it as this deployment's, Take offline deletes it too, and the Plan's
note says it goes once the new one serves.

## Where each resource comes from

Each resource of the Stack has a source, which the person chooses per
environment in the host's Production settings and never in the Stack, which
stays portable (`sources.js`). A choice in `choices.resources.<id>` is `{
source: "new", size }` (the default, and every choice from before sources),
`{ source: "existing", hostedServiceId }` or `{ source: "outside" }`.

- **New**: the Deploy makes `<app>-<resource>` at the provider, at the size
  chosen, priced and counted against the quotas, as before.
- **Existing**: it connects to a hosted service the provider lists now, of the
  resource's kind: one of the provider project's own that this deployment
  didn't make, or one another project shares with it (the adapter's
  `sharedResources()`, `{ id, name, kind, title, app, state, reachable,
  organisation }`). The Plan's resource lists them as `candidates`, by name and
  what each is, read from the provider and never guessed. One another project
  shares that has no public address is listed with `reachable: false`, and
  choosing it is refused (`production_source_unreachable`), saying it has no
  public address; a service of another kind is refused
  (`production_source_incompatible`), one the provider no longer lists
  (`production_source_unknown`). The Deploy records it as `referenced` (step
  `useResource`) and links it like a made one; it is never resized, priced,
  relabelled or deleted, and `deleteResource` refuses it
  (`production_deploy_resource_not_made`).
- **Outside**: the resource is no resource the provider makes or links:
  `needsWithSources` moves it to the needs' `supplied`, marked `outside` with
  its kind and bindings, so its settings are exactly the names
  `genesis/stack.md` binds (a bucket's `driver` is fixed by the release, as for
  one the provider runs). The person keeps their values as Production secrets
  (the section below), never in the Stack and never shown back, and each goes
  to every service, as every service uses every resource, so the app reads the
  same names whichever source it has.

With nothing chosen and nothing made or connected, a resource is proposed
`existing` when exactly one candidate it can reach exists, else `new`. A change
of source, or of the hosted service it connects to, is a change the Plan shows
(`changes`' `source` or `hostedService`) with a note saying what is left: what
the record holds of the resource is unlinked from every service and let go
(step `letGo`), never deleted. A hosted service the deployment made keeps its
data and loses Vibe64's labels, so it is the provider project's own from then on
and the Plan offers it as a candidate; one it connected was never its own.
Nothing outside the provider is ever deleted.

Before a release uses an outside resource, it is checked from where the app
runs: the release carries the engine's probe (`probe.js`, run from stdin by
`probeRunner.js`) and a task that runs it with the app's own settings
(`probeTask.js`; at mobilynet the release's `probe` task, its `migrate` task
running the check first, so migrations never run against a service that
fails). Each kind has its smallest proof: PostgreSQL and MySQL sign in and
answer `SELECT 1`, Redis answers `PING`, a bucket answers a signed `HEAD`, a
secrets store takes an AppRole sign-in, its token reads its own path and
round-trips a random value through its transit key (encrypt, then decrypt to
the same bytes, under a test context), then gives the token back; a transit
failure says it was the transit key and which step, and neither value is ever
said. A secrets store that gives `caCertificate` (the PEM of the private CA its
TLS uses) is trusted through that certificate in place of the system's, as the
app trusts it; one that is not a PEM certificate is refused as `invalid`
before anything connects. An outside secrets store's CA certificate is a
setting the Deploy never waits for (`sources.js`, `allowEmpty` from
`NEED_KINDS` `mayStayUnset`). TLS is required wherever the protocol has it (`rediss://`,
`https://`, a database url that turns TLS off is refused). An internal address
is refused before anything connects: loopback, private, shared (carrier-grade
NAT), link-local (where clouds answer their metadata), unique-local,
multicast, documentation, benchmarking, reserved and unspecified addresses, an
IPv4 address inside IPv6, any address of a network the checking machine's
interfaces are on, and names only a local network or a metadata service
answers; a name is resolved by the connection itself, so a name resolving to
such an address is refused as it connects. Each answer is `{ ok, reason, words
}`, `reason` one of `unreachable`, `refused`, `no_tls`, `internal`,
`not_found`, `timeout` and `invalid`, its words naming the host and never a
credential. A failed check fails the refresh with nothing rolled out, and the
Deploy reads the check's lines back from the task's logs and fails with them
(`run.probe`). The Deploy hands the first service its release again on every
Deploy while a resource is outside, so each Deploy checks it.

## The steps

`deploy()` reads the Plan again and refuses a Deploy whose hash is not the one
the owner confirmed (`production_deploy_plan_stale`) or whose plan has problems, takes
the lease `deploy:<deployment id>` for 600 seconds where the adapter takes
leases (refused `production_deploy_lease_held`, naming the holder and since when),
then does one step at a time (`nextStep`, `applyStep`), keeping the record after
each and renewing the lease before each, a wait's included, until the deployment
is live or failed, and gives the lease up however it ended (its first reads and
first save failing included); a provider that won't give it up is said (`lease`)
and never replaces the outcome, the lease ending by itself. Every call carries an idempotency key naming this
Deploy's run, so a call tried again gets its first answer while a later Deploy
asking the same again is not answered with an old one; a Deploy cut short
between a create and keeping its record is made whole by the next, which adopts
the thing labelled as that item (and a link already standing) rather than
making it twice.

A Deploy pauses (the caller's `pause`, 5 seconds at a host) only while it polls
something the provider has not done yet: after a wait step, after a call tried
again, and before a step it did already in this run, which it then decides
again from a read after that pause (the provider doesn't show yet what that
step did, or takes it only once something else ended, as a link asked before
the refresh that takes it is open: never asked again at once). It never pauses
after a step that finished, so steps the provider answers at once follow each
other at once. Until 1 Dec it paused after every step: a Production Deploy that
day paused 5 seconds after each of six steps answered at once, about 30
seconds of its 7 minutes. Measured on the two-service Stack
(tests/server/deploySteps.unit.test.js, at a host's 5 seconds): a redeploy of
unchanged code paused 3 times (15 s), each after a step that finished, and now
not at all; a Deploy of a new commit adding the domain's www name paused 20
times (100 s), 7 of them after a step that finished, and now 15 (75 s), each
while mobilynet built or rolled. In order:

1. a service whose exposure changed is deleted, to be made again;
2. each resource's hosted service is made, labelled, or resized, and waited for;
3. the domain is added to the provider project when none covers it, then each
   of the domain's other names (the release's `aliases`, such as its www name;
   none when it gives none). A release with other names is refused before the
   provider is asked anything, `production_deploy_aliases_invalid` (422) when
   one is no lowercase host name, is the domain itself or is named twice (the
   app's server would refuse to start with them), and
   `production_deploy_aliases_unsupported` (409) by an adapter without
   `takeDomain()` (Google Cloud's, AWS's), which can't route them: never dropped;
4. each service after the services it reaches, else (and among services that
   reach each other) internal ones first, in two passes. First every
   service that runs a release and is to be handed a new one is readied on the
   version it runs. It is linked to each resource it isn't linked to at the
   provider, so that release's instances start with them however soon the
   provider starts them: a provider that reuses a build starts a refresh's
   instances as the refresh starts (mobilynet's reconcile does both in one
   transaction; a production Deploy on 18 Nov handed a service a release at
   23:42:09, and its first instance started at 23:42:10). Every service is
   linked before the Deploy hands any release. Its settings go with its release,
   never ahead of it (below). Then, each service in turn: its release is uploaded, once per build (a service
   whose build another service was handed in this Deploy takes that one's version, built once), and its App Service made (labelled,
   internal ones with no routes, the public one routed at the domain and its
   other names with a connection to each service it reaches, or made with no
   route while another App Service the record holds has the domain or one of
   them: 7) with the count the Plan chose for
   it, or it is handed the release, bringing its settings where they differ from
   those it was given. Each resource it is still not linked to is
   linked the moment that refresh is open, and the refresh is waited for.
   mobilynet's refresh rolls to the count the service has as it rolls, so a
   release starts as many new instances as the service runs, and one that fails
   leaves the version before serving on that count.
   - A provider may take a link only with the service's new release under way:
     the release the service runs doesn't name the resource, it runs none yet,
     or the refresh moving it hasn't read its release. Its adapter then refuses
     the link with the engine's own code, `link_needs_release`; the mobilynet
     adapter answers mobilynet's `422 validation_failed` for those cases so. A
     link asked before the release is then made once its refresh is open. One
     asked while the refresh is open is asked again at the next step.
   - mobilynet checks a link against the release a service runs or, when that
     names no such need, against the release its refresh in progress (building
     or rolling) moves it to. Made against that release, the link's settings go
     into the refresh, and mobilynet replaces any instance the refresh started
     without them (`link_changed`). So a new service, one whose first release
     failed and a release naming a new resource are linked as soon as their
     refresh is open.
   - A refresh the provider holds starts nothing before every link is in
     place. Where the adapter has `startRefresh` (mobilynet's held refresh,
     M-B: its docs/stages/held-refresh.md), a service made, or handed a
     release, while a resource is not linked to it asks its refresh held
     (`hold: true` on the create or the release): mobilynet builds it, records
     `build_passed` and `held`, and keeps it `building` with no release task
     and no instance started. The engine links the service to each resource
     while it waits, waits while any of its links is `issuing` ("Waiting for
     the link of web to files"), then starts it (`startRefresh`, `POST
     /v1/services/{id}/refreshes/{rid}/actions/start`; one mobilynet no longer
     holds, `409 refresh_not_held`, is taken as started), so its first
     instance and its migrations start with every resource's settings and
     credential, however soon mobilynet would start them. Before, a reused
     build started a new service's first instances as its refresh started,
     before the link: on 1 Dec a Production Deploy's new web started without
     its bucket's settings and crash-looped about 8 minutes until the link was
     in place. A held refresh no Deploy starts would hold every later refresh
     of its service behind it, so the next Deploy ends one the last left
     (`settleLastRun`: "It was held for its links and never started, so it was
     ended."), and one a Deploy cut short made before its record kept it is
     read as the service's open update before its release is handed
     (`settleOpenRefresh`) and ended. A stop is allowed while a refresh is
     held: past its build, it started nothing (`refreshProgress`). An adapter
     without `startRefresh` (Google Cloud, AWS) links as before.
   - A link mobilynet failed while the refresh is held (its credential sync
     failed: `failed`, its `error` `credentials_failed`) counts as none, and
     nothing starts on it, though mobilynet still holds it (`linkFailed`):
     the Deploy removes the link (asked again while mobilynet holds it, it
     would be taken up as it is), ends each refresh it holds, nothing of
     them started, and fails naming it ("web was not started: its link to
     files failed at mobilynet (The credential sync failed.). …"). The next
     Deploy hands those services their releases again, held, and links them
     anew. The stand-in's `linksFail` fault fails a link as it is issued.
   - Linked first, a service whose running release names the resource gets the
     link's settings before its release's refresh starts. Its refresh starts
     every instance with them, and a failed refresh never ends that link.
     Linked after the release instead, as the engine did until 19 Nov, mobilynet
     queued the link's settings behind the move, and every instance of the new
     release started without the resource.
   - A release brings its service's settings (mobilynet main c3575399, 24 Nov):
     where they differ from those the service was given, the engine hands the
     release with them (`POST /v1/services/{id}/releases` by the version the
     release's upload made, with `settings`, `secrets` and `remove`, the names
     it was given before and no longer). The refresh starts its new instances
     and its release task (the migrations) with the service's settings changed
     by them, while the version before keeps serving with its own, and the
     service takes them only once that refresh succeeded: one that fails or is
     aborted leaves its settings as they were. So no instance of the version
     before ever restarts for this Deploy's settings, before or after its
     migrations ran. Until 24 Nov the engine gave every service its settings on
     the version it runs before any release: on 23 Nov a production
     Deploy did, computers' release migrated the database, and web's instances
     of the version before, restarting with web's new settings, migrated as they
     started and were refused by knex, twice. Settings ahead had come in on 19
     Nov so a Deploy could put right a release that fails for a setting's value
     (a setup code too short for a newer framework, deployed again four times
     with the value never sent); a release that brings its settings does that
     too: the owner changes the value and deploys again, and the release brings
     it. A value the version before refuses, which the release takes, needs no
     detour either.
   - mobilynet checks what a release brings as it checks a settings replace:
     never a name a need's link sets (given or removed), a setting the release
     declares otherwise `422 validation_failed`, and, while no other refresh of
     the service is open, the service's settings with them must hold every
     setting the release requires (`422 settings_missing`) and at most as many
     as its region holds (199, or 49 while a host of the region runs an agent
     before 2.9.0); behind an open refresh they are checked as its build
     passed. It takes a name the release doesn't declare as a plain setting or
     a secret, text of up to 4096 characters, so a Production Env entry, which
     no release declares, goes with any release (decided 19 Nov). Bringing
     settings needs the key's `services:manage` beside `services:deploy`.
   - A setting a service requires that the Production Env has no value for (a
     generated secret it doesn't hold; Production's own and the Reaches
     settings have theirs from Production and the provider) would fail the
     release or the App Service requiring it, so the Deploy fails before any
     change, naming it and the fix: give it a value in the Production Env, then
     deploy.
   - The record counts settings as given (their hash, `settingsHash`, and their
     names, `settingNames`, which a later release's `remove` needs) once the
     refresh that brought them succeeded; the run holds them as `bringing`
     until then, and a Deploy reading how a stopped one's refresh ended
     (`settleLastRun`) counts them only if it succeeded. A record kept before
     the names were has no names, so after that release succeeds it keeps no
     hash and 6 replaces the settings once, dropping names no longer given: the
     one Deploy after an editor before 7f3529167 kept a record rolls each
     service whose settings it brings twice (a two-service app's production
     Deploy of 24 Nov), and none after it does, its names kept; on 25 Nov no Production
     record from before it remained, so that roll is not needed for day 0. A
     service whose settings name one this Deploy still makes (a Reaches of a
     new service) is handed its release without them and given them in 6, on
     that release. Until 25 Nov
     an internal service reaching the public one came first and waited for its
     address, so their first Deploy never made either. Services that reach each
     other, none made yet, can't start, since a provider gives an address only
     once the service is made and mobilynet refuses a release without a setting
     it declares: the Deploy fails before making any App Service ("computers
     reaches web, which can't start before computers does, and neither runs
     yet: take one of their Reaches lines out of genesis/stack.md until both
     run, then deploy to production."). Google and AWS bring them the same way,
     in the release's own revision or template.
   - A refresh that fails ends the links mobilynet made against the release it
     moved to, which the record lets go so the next Deploy makes them again,
     and fails the Deploy with the service's reason. Services not yet moved keep
     serving their version.
   - The record names each link the engine made, but a link counts only while
     the provider holds it. The mobilynet adapter's inventory lists, for each
     hosted service Vibe64 made, the links mobilynet holds (issuing, active or
     failed), and a link the record names that mobilynet ended counts as none,
     so the next step makes it again. mobilynet ends every link the release a
     service still runs doesn't name when a refresh of it fails or is aborted
     (one its refresh still under way moves to names stays, until that one ends),
     whichever run made the link and even when no Deploy reads that refresh
     (the run that made it stopped first, and the next began while it was
     still open). An owner may also remove a link by hand.
   A link mobilynet still holds that a record made again from labels
   lacks is taken up when the link is asked again (`need_linked`). Adapters that
   list no links (Google Cloud, AWS) are taken at the record's word.
   The record keeps, with each service, the release it was last handed: its
   upload's SHA-256 and its declaration (`releaseDigest`) and the version. A
   service still running that version with no error, for the same upload, keeps
   it and is handed no release, since a provider refreshes onto every release it
   is handed, even the one it runs; so a Deploy that changes only a size
   replaces no instance for nothing. One whose release failed, or whose
   record was made again from labels, is handed its release again.
   Where the adapter runs a release's task (mobilynet's does; Google Cloud's
   and AWS's run none, and their serve scripts migrate), the first release this Deploy
   hands (a new App Service's or a release of one) carries the migrations
   (`task: "migrate"`, `migrations.js`), unless the database already ran this code's: the
   record keeps, once they ran, the fingerprint of the archive they migrated
   (`migrated`, `{ fingerprint, release, at }` for the last 50, newest first).
   So an earlier version deployed again runs none, and its log says it runs on
   the later release's schema: deploying an earlier version returns its code,
   never its schema. The provider runs them once, on
   a temporary machine of the new release with its settings and links, after
   its build passed and before any of its instances starts; a later release in
   the same Deploy carries none. That machine is the size of the service whose
   release carries them: mobilynet runs a release task on one instance of its
   service's size and takes no other, and the Stack's Deployment gives Migrate
   no size. The first release handed is the first service in this step's order,
   so a two-service app whose public service reaches the larger internal one
   migrates on the internal one's size (a Production Deploy on 1 Dec: 8 vCPU
   and 16 GiB for about 50 seconds, metered only while it lives). It asks
   mobilynet for as much room as that service's first new instance, which
   starts as the task ends, so a region too full for one refuses that release
   either way (`no_capacity`, naming each host's rule).
   No order of the engine's makes it smaller: the migrations must ride the
   first release, and a service is never handed its release before the
   services it reaches. The simplest sound rule, the smallest size among the
   release's services that run Migrate, needs mobilynet to take a release
   task's size with the release that asks for it; the engine would then name
   it, and an adapter without it would keep the service's. Migrations that
   fail fail that refresh with
   nothing rolled out and the Deploy with the provider's reason (mobilynet's
   names how the task ended, `failed`, `timeout` or `machine_failed`, and where
   its output is), the version before still serving, and the next Deploy runs
   them again. The provider gives no exit code or output: their output is the
   logs of the instance they ran on, which the step reading the refresh names. A release that
   fails after its migrations ran says that the version before serves on the
   migrated database, and the next Deploy doesn't run them again.
   A service whose App Service runs another app than its build's (the Plan's
   `replaced`, above) is made again beside it: its release is its build's, an
   upload or another service's version, and the new App Service takes the
   name it always had, or `<name>-2` while the old one holds it (the one after
   takes the name again, once an App Service of that name an earlier Deploy
   deleted is gone: mobilynet drains it first, and the Deploy waits for it,
   "Waiting for the old computers to go", as it does for a service made again
   under its own name). Each service that reaches it is given a connection to
   the new one ahead of the release or settings that reach it, never losing the
   old one's until 6. The new one is linked to every resource as a new service
   is, once its refresh is open, and the old one serves until 8. A Deploy cut
   short once the new one was made, before its record kept it, is finished by
   the next, which adopts it by its labels and makes none twice;
5. a resource the Stack no longer names is unlinked from the services that
   stay and kept with its data;
6. each service's settings (`settingValues`: Production's own, each Reaches
   setting the reached service's private address, the Production Env's values
   for the names it is given, and the public service's `APP_REDIRECT_HOSTS`, the
   domain's other names comma-separated, while it has any: a JSKIT app's server
   answers a request for one with a 301 to the same path at `APP_PUBLIC_URL`.
   No release declares it, so adding or removing a name is a settings refresh
   of the release the service runs, and neither a Production Env entry nor a
   Stack service's `Setting` or `Reaches` may name it. So with
   `TRUSTED_PROXIES`, the proxies a JSKIT app believes, given only where the
   adapter names the balancer in front of each service (`trustedProxies()`:
   AWS's and Google's): mobilynet tells each app itself the addresses its edge
   reaches it from (`MOBILYNET_EDGE_ADDRESSES`), which JSKIT believes while
   `TRUSTED_PROXIES` is unset and a value the app held would override, so a
   mobilynet service is given none, and one an earlier Deploy gave goes with
   the next release, named in its `remove` as any name no longer given) where they differ from those it was given: a
   service that kept its release, so that a change of the Production Env alone
   is a settings refresh of the release it runs, or one handed its release
   without them (4: they name a service this Deploy made). Then the services it reaches and its size, only once
   every move ended: mobilynet refuses a settings replace while a link made
   ahead of an open refresh stands. The record's choices follow each size the
   Deploy sets, so a Deploy that fails after one leaves the next Plan starting
   from what runs. The record counts a settings
   refresh's settings as given once it succeeded, as a release's (4): one that
   fails leaves the service with those it had, so the next Deploy gives them
   again, and after a Deploy that stopped while one ran, the next gives them
   again unless it reads that it succeeded: one still running may yet fail;
7. the domain and its other names, where the adapter lists the names each App
   Service's routes send it (`hosts`, mobilynet's inventory) and the public
   service lacks any, are routed to it once it runs its release healthy
   (`takeDomain`, `address.js`), the whole list in one call (mobilynet replaces
   a service's names), each moved only from the App Service the record holds
   that has it. A Deploy routes no name away: the owner's change of the names
   moves them at once (`moveDomain`). The domain is moved in one call from the
   App Service the record holds that has it, so a
   renamed public service (made in 4 without the domain while the one it
   replaces still served, where mobilynet refused it `name_taken` until 20 Nov)
   takes the address with no gap and the same DNS target before the old one is
   deleted; a public service lacking it otherwise (its route deleted or moved by
   hand) asks for it plainly, which the provider refuses when a thing the record
   doesn't hold has it, failing the Deploy with its reason;
8. an App Service made in another's place (4: one whose app was not its build's)
   has the one it replaced deleted once it serves its release and the services
   reaching it reach it (6); then a service the Stack no longer names is
   deleted;
9. live, once every service runs its release on as many healthy instances as
   the provider runs it on now (its live count, whatever set it; 1 where the
   provider reports none) and its last refresh (a link's or a change's) did not
   fail. Where the adapter names the address's DNS target that stays
   (`domainRecords()`'s `target`: a mobilynet route's own name), a Deploy that
   goes live tells it once (`{ kind: "address", host, target, previous, words
   }`) when the record holds none or another, and keeps it (`record.address`,
   what the owner was told): "app.example.com's DNS target is
   rte-k7m2abcdef.routes.apps.example.com, which stays the same through Take
   offline, every Deploy and a replaced App Service. If its CNAME (or ALIAS)
   names anything else, such as an App Service's own name, change it once."
   Every deployment recorded before 20 Nov hears it once at its next live
   Deploy; a read of it that fails never fails a live Deploy.

So a Deploy changes only what changed. A hosted service is made once and then
only resized when its chosen size changes, and is never made again, restarted or
given a new setting; a link is made once and kept while the provider holds it,
so the same server keeps the same login, and a Deploy makes one again only for a
link the provider ended. Only an App Service whose release changed (its code,
its declaration: the Stack, never the Production Env) or whose last release
failed is handed a release, and so gets new machines; the others keep theirs.
One whose Production Env entries alone changed keeps its release and gets a
settings refresh of it. One whose settings changed with its release gets them
with that release, once: the version it runs keeps serving with its own until
the release succeeds, and a release that fails leaves them as they were. A Deploy of unchanged code, Stack and Production Env sends the provider
nothing but its lease. The migrations run at most once per
Deploy, and not at all when no release is handed or the database already ran
this code's. The engine's tests hold the provider to these exact writes
(deploySteps: an unchanged redeploy, one of two services changed, a failed
release handed again, the migrations run, skipped and failing, a secret's new
value brought by the release it fixes, a Production Env entry added, changed
or removed on unchanged code given as a settings refresh alone with the same
release digest and no upload or release, a new generated secret brought by
the release requiring it, a fixed value and a new entry brought together and
the entry removed by the next release, a required setting the Production Env
has no value for refused before any change, a value the version before would
refuse brought by the release that takes it, a release that fails leaving the
service's settings and the record's as they were, and a Deploy resumed after a
release that brought settings succeeded, failed or still ran) and to the 23 Nov
Deploy: a two-service Deploy hands each release with its new settings and no
instance of the version before ever starts, before or after the migrations ran,
nor after a Deploy that stopped once they ran. A model of knex's migration list
in the stand-in (an instance whose release migrates as it starts refuses a
database holding a later release's migrations) is what failed the Deploy as it
failed on 23 Nov. Two parts rest on mobilynet: a link made ahead of a failed
refresh ends with it (M14), so the next Deploy makes it again with a new login;
and the migrations run once only where the provider runs a release's task.

A refusal from the provider (a quota, the spending cap) fails the Deploy with
its reason after the step's own words, as its log named it (`stepWords`:
"Making the hosted service for database: …", never the step's kind), the
record kept as far as it got; an answer the provider may give later is tried
again. That holds for the provider read at the top of each step
too: a read that got no answer, a 5xx or the provider's rate limit (as a Deploy
waiting minutes for a build may meet) is tried again, one pause later, then two,
four and at most six (30 seconds at a caller's 5), for as long as the Deploy
waits, so the run lives until it is live or failed; before, one such read ended
the run with its record still deploying. The reads a Deploy makes before it
changes anything (the offer, the inventory, the proxies in front of each
service where the provider names them: `firstRead`)
are tried again with the same pauses, at most five times, after which it stops
`production_deploy_unanswered` ("mobilynet didn't answer, so the Deploy
stopped before changing anything. Deploy again."), having kept no record and
asked the provider nothing else; before, the first such read that got no
answer ended the Deploy with the transport's own error.

mobilynet allows each API key 20 requests a second and 600 a minute, and
answers past them `429 rate_limited` with Retry-After. The mobilynet client
(`client.js`) paces each key for every client of it in the process together
(`KEY_PACE`: at most 10 starts in any second, 400 in any minute, 6 short
requests in flight; a long poll or an upload counts towards the starts alone),
and waits out a `429 rate_limited` with a wait of 10 seconds or less, then sends
it again, at most three times, a write too, since mobilynet refused it before
doing anything; never a read proved by an authenticator code. The client the
editor keeps per key also keeps its reads (`KEPT_READS`): the prices, the hosted
catalogue and the regions for 5 minutes, and the project's picture (App
Services, hosted services and their links and backups, domains, routes, quotas
and app secrets' names) for 10 seconds, joined while one goes on and emptied by
any change it sends, so every part of the Production page reads it once. The read
at the top of each step, and Take offline's between its deletes, asks
mobilynet again (`inventory({ fresh: true })`). On 1 Dec one load of the page
had sent 149 requests in a minute and met the limit; one project's page then
sent 13 (tests/server/vibe64DeployMobilynetReads.unit.test.js). A client over a
stand-in neither paces nor keeps unless told.

A mobilynet key can need approval (mobilynet's held keys): it opens nothing
alone, and each request it makes but a few reads is answered `428
approval_required`, naming an approval, until the organisation's approver
answers it with `mn approve` on an owner's or admin's own computer. The client
treats that answer as a wait, not a refusal (`approvals.js`): it tells the run that made the
request (`tellWait` in `report.js`; a Deploy reports it as `{ kind: "wait",
for: "approval", words, approval }`, "Waiting for approval: run mn approve on
your computer (or ask an owner or admin of the mobilynet organisation to run it
on theirs), and approve this request: …", the line the approver sees), reads
the approval (`GET /v1/approvals/{id}?wait=25`, a long poll that holds no slot
in flight) until it is no longer `waiting`, at most five times, and sends an
approved request again as it was, byte for byte with its Idempotency-Key (the
caller's, or none, never a new one), its body or its upload (a prebuilt
release's tar made anew from its output's file, its SHA-256 named before it
streams), adding `MobilyNet-Approval`. It does so once: a request asked to be
approved again after it was, or answered `428` naming no approval, stops. So
does every refusal of the approval, mobilynet's own `403 approval_refused` (no
approver live as the request was filed) among them; both codes wait for a
person, never tried again, in the engine's words by mobilynet's reason ("This
key needs approval for each request, and no approver of its mobilynet
organisation is running mn approve: run mn approve on your computer (or ask an
owner or admin of the mobilynet organisation to run it on theirs), then try
again."; for `refused`, "… and the approver refused it: ask the approver why
before trying again."). Only `refused` asks the approver why: a read of the
approval that names none, or ends in a state without a reason, is told by that
state's own words where mobilynet's reasons have some (`expired`: "… and its
approval wasn't used within 60 seconds"), else by the state itself ("… and
mobilynet refused its approval (cancelled)"), with mn approve's step. Each call's own async context names its run
(`tellingWaits`), so a client that two runs and a page share tells each run its
own calls' waits alone, and a call made outside any run waits as well, telling
nobody. A key that needs no approval is never answered `428`: it sends exactly
what it sent before (tests/server/vibe64DeployMobilynetApproval.unit.test.js).

While it keeps its reads, the client reads the picture through the project's
overview where mobilynet answers one (`GET /v1/projects/{p}/overview`: the App
Services, app secrets' names, hosted services, their links, domains, routes and
quotas, each as its list shows it, in one read; `createPictureLists`). Each list
is taken from it as its own read would answer it: the hosted services without
the backups' counts the overview adds, a hosted service's links only where the
overview lists the hosted service, an app's secrets only for a name mobilynet's
list takes, the domains and routes only when there are some (a mobilynet with
no edge answers them empty there and refuses their lists). A part the overview
leaves null (its scope one the key lacks) is read from its list, which refuses
it as before. A `404` (a mobilynet before its overview, or a project the key
doesn't reach), a `409 overview_too_large` or a `403 scope_missing` is read from
the lists, and the overview isn't asked again for 5 minutes; any other refusal
is thrown as a list's. The inventory reads one moment of the picture
(`picture`): its first read of the overview is mobilynet's when fresh and its
later reads (the hosted services, each one's links) take that answer unless a
change was sent since, so each step of a Deploy reads the overview once. The
backups' detail (restorable windows, disk backups) stays its own read. One
project's page now sends 6 requests (the overview, each hosted service's
backups, the prices, the catalogue and the regions), and the Deploy press of the
two-service Stack 35 where the lists cost 93 (20 reads of the overview for 21 of
the picture); an older mobilynet's page sends its 13 and one overview asked
every 5 minutes.

A Deploy's read right after a wait step, and each of Take offline's reads after
its first, asks the overview to wait for a change (`inventory({ fresh: true,
wait: true, signal })`): the client sends `since` the version its reader read
last (the reads with the same `signal`, the Deploy's, or with none; so another
Deploy's read in between, or a page's, never makes it miss a change) and
`wait=20`, and mobilynet holds the read until its version is another, or 20
seconds (its docs/stages/project-overview.md, "Waiting for a change"). Such a
read is answered first, on its own, the moment's other lists taking its answer,
and a page's read never joins it, so the card never waits with a Deploy. The
Deploy's `signal` is the owner's Stop: it cuts the read short and the Deploy
stops at once. A signal once aborted asks no more waits of that Deploy. While
nothing changes, a Deploy that waits read the overview 12 times a minute (after
every 5-second pause) and now about 2.4 (tests/server/vibe64DeployMobilynetReads.unit.test.js,
at 40 ms a stand-in second: 11 against 3). The stand-in holds such a read as
mobilynet does, looking again each of its seconds (`secondMs`, a real one by
default), and ends it when its asker aborts; `holding()` counts those held.
Take offline waits ten minutes at most, however long its reads take.

A Deploy first reads how each refresh
the Deploy before it started, and never read, ended (`settleLastRun`: that one
stopped in its wait): one that failed or was aborted is let go as that Deploy
would have let it go, its links made ahead dropped, since they ended with it,
and its service handed its release again, so a Deploy after a run that stopped
makes the links again and reuses everything else it made. A Deploy never deletes or makes again a hosted service
and never acts on a thing the record does not hold. `takeOffline()` deletes the
services, public first, and keeps every resource (and at mobilynet the domain's
route, which then sends to nothing and keeps its name, certificate and DNS
target, so the next Deploy's public service takes it): it keeps the record without
them (`save`) once each delete is asked, then reads the provider again
(`pause` between reads, 5 seconds unless given) until it lists none of them,
and returns. A provider still removing some after `maxReads` reads (120 unless
given) or ten minutes is refused `production_deploy_offline_unfinished`, naming them; they take no
new requests by then, and the provider finishes by itself. `deleteResource()`
deletes a disconnected resource and its data only when the owner typed its
name.

Both say what they do as they do it, through the caller's `report(event)`:
each step as it starts and ends (`{ kind: "step", phase: "start" | "done" |
"refused", step, words, service?, resource?, refresh? }`) in the engine's own
words (`stepWords`, in `report.js`: "Making the hosted service for database",
"Uploading the release of web", "Making App Service web, public behind the
load balancer at app.example.com", "Updating the settings of web", "Handing App
Service web the new release", "Linking web to database", "Reading how the
update of web ended", "Deleting App Service web"), each wait when its words
change, each call the provider holds for a person as it starts (`{ kind:
"wait", for: "approval", words, approval }`, a Deploy's), each call
tried again (`{ kind: "retry", words, message }`), each service gone at Take
offline and the end (`{ kind: "end", outcome, migrations? }`). Where the
provider runs the migrations as a release's task, the step that hands them says
so ("…, which first runs the migrations once"; its `message`: "Its refresh runs
the migrations once, on a temporary machine of the new release, before any
instance starts."), the first hand-over that needs none says "Migrations
skipped: the database already ran this code's migrations.", the step reading
the refresh says how they went and where their output is ("The migrations ran
once. Their output is in the logs of vps_….", or "The migrations failed: they
exited with an error. Their output is in the logs of vps_…."), and the end says
`migrations`: `ran`, `failed`, `asked` or `skipped`. A step that starts a refresh,
or reads how one ended, names it (`refresh: { serviceId, refreshId }`), so the
caller can follow what the provider does in it. No event carries a setting's
value, and a report that throws or rejects never stops the run. Every event has
its time (`at`).

Every App Service the mobilynet adapter makes asks for mobilynet's shortest
drain, 30 seconds (`DRAIN_SECONDS`; genesis/stack.md has no line for it): an
instance leaving (a count lowered, a refresh replacing it, its service deleted)
leaves the load balancer, has that long to finish the requests it has, then
gets a stop signal and as long again.

Linking against the release a refresh moves to is mobilynet's engine-support
M14, in its final shape, which its stand-in follows: only the refresh in
progress counts, never a queued one; the link's settings go into that refresh
and every change of settings queued behind it, and instances it started
already are replaced (`link_changed`); when it fails, a link made ahead ends
and its settings leave the changes queued. A change queued behind it that is
aborted leaves that link, which ends only with the refresh it was made ahead
of (the stand-in's reading, to confirm against mobilynet). A link a service's running release
and its release ahead both name is not made ahead: its settings refresh queues
behind the move, and starts, as mobilynet's does, on the release that move
brought (a settings or size refresh runs on the release its service runs as it
starts, never the one it ran when queued). That is why the engine links such a
service before handing it its release. A link removed while its service's first
release is still under way leaves that release, its fields taken out of it. A
link a service that runs a release can't take or let go, since a setting that
release requires is given by nothing now (an app secret it took, removed since),
is refused `422 settings_missing` with nothing changed, and so are its removal
and its hosted service's delete with its links. The stand-in's `instantBuilds` switch
starts a refresh whose build is done, and its first instances, in the step it
starts, as mobilynet does with a reused build; a refresh asked held waits all
the same, its build passed, until it is started. Until mobilynet runs M14, mobilynet links only against the
release a service runs, and the first Deploy of an application whose serve
script needs its database there fails.

## Stopping a Deploy

A host offers the owner a way out of a Deploy that waits, such as one whose
build is queued at its provider behind another (23 Nov: a release's build sat
queued 25 minutes behind another build of its project waiting for a build
server with its base, and nothing could end it). `deploy()` takes
`stopAsked`, which answers once whether the owner asked to stop since it was
last called; the Deploy asks it at each step's boundary, and the host wakes
it from its pause so the boundary comes at once, and aborts its `signal`, which
ends a read waiting for the provider to change. `deployStopOf(adapter,
record)` (`stop.js`) decides, from the record as the Deploy kept it last:

- a run not deploying holds nothing open: allowed, with nothing to stop;
- a service this Deploy handed its release (`handed` on its run state) whose
  update ended already runs it: refused, as stopping would leave Production
  partly on the new release;
- an update past its build (the adapter's `refreshProgress` says `started`:
  its build passed, its release task, the migrations, or a new instance
  started, or it rolls) is refused, a settings update's instances restarting
  likewise; one held for its links (The steps, 4) started nothing and is not
  past its build, and its passed build is left alone;
- otherwise allowed, naming each update still `queued` or `building` with its
  build.

Allowed, the Deploy tells `{ kind: "step", step: "stop" }` start and done,
stops each update at the provider (`stopRefresh`: the update aborted, then its
build ended, so it no longer holds its project's queue), keeps the record with
its run `stopped` (each service's update still named), tells `{ kind: "end",
outcome: "stopped" }` with what it ended, and answers outcome `stopped`; its
lease is given up as at any end. The services keep the version they ran. The
next Deploy reads how those updates ended as it reads a Deploy that stopped in
its wait (`settleLastRun`: an update aborted with no error "was stopped with
the last Deploy"), drops the links made against them and hands their releases
again, which the provider builds again. Refused, the Deploy tells the stop
`refused` with the reason, in words the owner reads ("This Deploy can't be
stopped now. … It goes on and ends by itself: Live, or Failed with its
reason."), and goes on. A provider that doesn't answer the stop's reads is
tried again at the next boundary.

## The record

The record (`record.js`) keys what was made by (environment, kind, name), each
with the provider's id and name; everything the engine makes carries the labels
`vibe64-deployment`, `vibe64-app`, `vibe64-environment` and `vibe64-item`, so
`rebuildFromLabels()` makes the record again from the provider. Its file, in
the editor's private state, is written only over the revision its writer read:
another writer's change refuses it `production_deploy_record_stale`, in the
owner's words ("Production's record changed while this ran, so it stopped
before writing over that change: try again."), the revisions in its `details`.
The links it names are believed only while the provider holds them, where the
adapter lists them (The steps, 4). It keeps each service's size and no count:
the provider holds the count (An App Service's count). A record written before
19 Nov 2026 holds a count in each service's item and choices; the Plan, the
steps and `setInstances()` ignore it, nothing reads or upgrades it, and the next
Deploy that goes live or changes a size writes choices without it.

## Production's secrets at the provider

A host may keep no value of Production's secrets: the provider holds them
(`secrets.js`), and a Deploy given `secrets` gives each service references to
them (`deploySecrets.js`). Each adapter answers `secretsOf(where)`: the secrets
of one deployment's app (`{ deploymentId, app }`), or, at mobilynet alone, of
the app a machine runs (`{ vps, app }`, a signed release), as `{ applies, list,
read, set, remove, deployed? }`. `applies` says when a change reaches
Production: at the next Deploy (`deploy`), or at once (`now`, a machine's app).
`list` answers names, set times and each value's `revision`, the provider's own
word for the value it holds now (an AWS version id, a Google version's number,
a mobilynet app secret's id), never a value; `read` answers one value, which a
host may require the person present to show. A secret goes to each service the
Stack declares it secret on (its generated secrets every service, its setup
code the public one) and each service the host's scope names for it
(`secrets.scope`, `{ [name]: serviceIds }`, where the host's record says each
goes), and a name with neither to the public service alone, as a Production Env
entry naming no service does (`secretServices`). The scope is the host's one
say: a release's settings, which carry its Production Env entries too, never
decide where a secret goes, nor what a Deploy stops on lacking
(`missingSecrets`, from the Stack alone). Nor does a scope move what the Stack
makes itself (`madeNames`: its generated secrets and its setup code), which
goes where the Stack declares it alone, so no host's scope gives the first
account's setup code to an internal service, and a scope of one naming a
service there isn't refuses nothing.

The rules every provider shares are checked before any of its calls
(`productionSecretsOf`): a name an environment takes and no name Production
gives itself, a resource binds or the Stack fixes (`secretNameProblem`), and a
value of 1 to 4096 characters with no NUL (`secretValueProblem`). A refusal is a
deployError with one of `SECRET_ERRORS`' codes (`secret_name_invalid`,
`secret_value_invalid`, `secret_not_found`, `secret_restore_only`,
`secret_name_taken`, `secret_limit_reached`, `secret_read_refused` with its
reason, `secret_conflict`),
never tried again, and no refusal, log or report carries a value
(`withoutValue`); a set or removal refused for another writer is tried three
times.

A Deploy given `secrets`:

1. is refused `production_secrets_scope_invalid` (422) where `secrets.scope`
   gives a secret to a service the Deployment doesn't have (but one the Stack
   makes itself, whose scope is passed over), before the
   provider is asked anything, with the words of a Production Env entry naming
   one (`unknownServicesProblem`); then lists the provider's secrets once,
   before it changes anything. It is refused `production_plan_changed` where
   `secrets.hash` is not their `secretsHash` (the list the owner saw), and
   `production_secrets_missing` ("Set these first: A (for web), B (for web,
   workers).", `details.missing` each `{ name, services }`) where a setting a
   service requires, or a supplied resource needs for the services its secret
   would go to, is given to that service by neither a plain Production Env
   entry nor the provider (`missingSecrets`); a name the provider holds is its
   alone, so a plain entry of that name gives it no service the provider's
   doesn't go to. Where the provider bounds how many secrets one service reads
   (`readsMost`, AWS's 48), it is refused `production_secrets_too_many` (422,
   "AWS reads at most 48 Production secrets per service: web would read 49
   while this Deploy runs, …", `details` `{ service, reads, most }`) where a
   service would read more while the Deploy runs: those it runs now (the
   inventory's `secretRevisions`) and those it is given, generated and made
   ones too;
2. under its lease, makes each generated secret, and each the host makes
   (`secrets.makers`: the setup code, on a first Deploy), that the provider
   doesn't list, once (`ensureGenerated`, with the run's idempotency key): the
   value lives in memory alone, every report event after hides it as
   `[secret]` (`maskingReport`), and the names made are said (`{ kind:
   "secrets", words, made }`);
3. gives every service its plain settings alone, none a declared secret and
   none under a listed name (one writer per name), and `secretRefs`, those of
   the list it read that go to it (`[{ name, revision }]`, `secretRefsByService`)
   with `secretsHash`, the whole list's: AWS and Google wire one reference per
   name, pinned to its revision, and mobilynet's App Services take those names
   of the app's secrets as their refresh starts. The record keeps the plain
   settings' names and a hash of them and of the secrets' names alone, so the
   first such Deploy of a service that held its secrets as its own brings
   `remove` of those names, once;
4. gives a service its values again, with its release or as a settings refresh
   (The steps, 6), where its plain settings or the names of its secrets differ
   from those it was given (a scope widened or narrowed reaches only the
   services it changes), or the revisions it runs of its own secrets (the
   inventory's `secretRevisions`; one it reports of another name is not looked
   at) differ from the list and this Deploy has not given it that list yet: a
   Set while a Deploy runs reaches a service whose refresh starts after it
   (mobilynet's) and is not given again, so a Deploy ends; the next Deploy gives
   the new list to the services it goes to;
5. once live, tells the provider the revisions the services run (`deployed`):
   AWS moves its own staging label `VIBE64DEPLOYED` onto them, narrows each
   service's role to the secrets it runs, and deletes, recoverable for a week,
   a removed secret and a service's JSON secret of before that no service runs;
   Google takes each secret from the accounts of the deployment's services that
   no longer run it, destroys every version but the pinned and the latest, and
   deletes what no service runs. So a scope narrowed takes a service's read away
   once the Deploy is live, while what it ran stays readable until then (a
   revision ECS puts back, a machine of the version before). A failure is said
   and never fails the Deploy; the next live one tells it again.

A Deploy without `secrets` gives the Production Env's values as each service's
own, as before. A host that held sealed copies moves each to the provider
(`moveSealed`, its idempotency key the project, the name and the copy's
revision), deleting its copy once the provider answered; a copy refused stays,
named with why.

- **mobilynet:** the app's secrets, which every App Service naming the app as
  its `secretsApp` takes as its next release or settings refresh starts and
  keeps, once that refresh succeeded, through a scale-out. Every App Service the
  adapter makes names the deployment's app, and one made before names it once,
  just before its next release, which removes the copies it held as its own of
  the app's secrets: mobilynet takes the name while it still holds them (its
  next release or settings refresh refuses one it keeps), and refuses an app
  one of whose secrets its release fixes or a link fills (`appSecrets.<name>`).
  Of the app's secrets a service takes only those its `secretRefs` name
  (`appSecretNames`, sorted): the adapter names them at its create, and before
  a release or settings refresh in the same PATCH as the app whenever either
  differs; a release bringing no values leaves them as they are. Only a name a
  service takes counts in mobilynet's clash checks. A mobilynet before
  2f1140f8f shows no `appSecretNames` and refuses the field: a create, release
  or settings refresh that would name them is refused before mobilynet is asked
  (`mobilynet_app_secret_names_missing`, naming the mobilynet it needs), where
  the project's services show none, or mobilynet refuses the field at a create.
  A value is read only with `secrets:read` and the key
  creator's fresh code (the `MobilyNet-Authenticator-Code` header, sent with a
  read alone; a wrong or used code and locked codes are refused, never tried
  again), or with a key no person made that holds `secrets:read` alone for at
  most 10 minutes, at most 60 reads an hour. A service's own value under an app
  secret's name is refused unless its release removes it, and a name a release
  of a service taking the app's secrets fixes, or a link fills, is
  `secret_name_taken`; a new name once the app holds 100 secrets is
  `secret_limit_reached`, so a list and a service's take hold every one. A
  machine's app's secrets are the names the release it runs declares secret
  (`readVpsApp`'s `declaredSettings`), and apply at once: one its operator
  alone sets (`operatorOnly`, listed `restoreOnly`) is listed, never read, set
  or removed; a value held under another name is neither listed nor read; a set
  is refused restore only first, then for its value, then for a name the
  release doesn't declare a secret or fixes (`secret_name_taken`). A refused
  name says mobilynet's own reason beside it, as no code tells them apart. A
  restore-only removal and a full app are told apart by mobilynet's field
  codes alone (`setting_restore_only`, `app_secrets_full`), never by its words:
  without them, as mobilynet answers before its release 3, each stays the
  generic refusal, saying why in mobilynet's words, as every removal refused
  under the setting's name does.
- **AWS:** one Secrets Manager secret per name,
  `vibe64/<deployment id>/secrets/<NAME>`, tagged as the deployment's; a set
  makes the version named by a UUID of the engine's key, a removal tags it.
  ECS references `arn:::versionId`; a machine's spec names each secret's ARN and
  version with an empty key. Each service starts with a role of its own (its
  tasks' execution role, or its machines' role and instance profile), which
  reads by ARN the secrets its spec names and no other service's: a refresh
  adds those it gives, and once live what the service no longer runs is taken
  away; a deleted service's role reads none, and the two roles every service
  shared before (each reading `vibe64/<deployment id>/*`) read none once a
  Deploy is live. Each is listed by its own DescribeSecret, as ListSecrets may
  answer what it held minutes ago.
- **Google:** one Secret Manager secret per name and deployment,
  `<deployment id>-<NAME>`, labelled; a removal labels it and keeps its
  versions. Cloud Run names the version, a machine's metadata names it, and
  each service's own account reads it, shared with it as it is given the
  secret and taken from it once a live Deploy finds it no longer runs it; a
  deleted service's binding (Google names it `deleted:serviceAccount:…`) goes
  at the same time.

## An App Service's count

How many instances an App Service runs is a running setting the provider holds,
never part of a Deploy, which makes a service with the count its Plan chose and
then never sets, puts back, keeps or waits on a stored one (`instances.js`). It
is set at the provider, at once, by `setInstances(adapter, record, needs, {
service, instances })`, the owner's scale action, by the provider's own
controls, or by an app scaling its own service with a key of its own (at
mobilynet, a project key with `services:deploy`). `setInstances()` refuses a
service the record holds no item for, or the Stack doesn't name,
`production_deploy_item_unknown` (404), and a count that isn't a whole number within
the Stack's `- Instances:` range `production_deploy_instances_outside` (422), naming the
range ("computers runs 1 to 20 instances, as genesis/stack.md's - Instances:
says."), before it asks the provider anything. Then it is one call of the
adapter's `changeService(id, { instances })`, with an idempotency key of its own
each time, so a count set again after an app or the provider changed it is asked
again, not answered with the first answer. The provider may still refuse it (its
own limits, a quota, no room for more), with its reason. It answers `{ service,
instances, refreshId }` and leaves the record unchanged:

- mobilynet: `PATCH /v1/services/{id}` with `instances` (`services:deploy`),
  which places or drains instances at once and starts no refresh; mobilynet
  takes 1 to 100 and refuses a count its project's quota or the region can't
  place, the count staying as it was. Its stand-in does the same, keeping each
  key's first answer.
- AWS: a Fargate service's `desiredCount` (ECS `UpdateService`), or a machine
  service's Auto Scaling group (`MinSize` and `DesiredCapacity` the count,
  `MaxSize` twice it), in place, no refresh.
- Google Cloud: a Cloud Run service's scaling (`minInstanceCount` and
  `maxInstanceCount` the count, no new revision), or a managed instance group's
  resize, in place, no refresh.

A later Deploy hands each release onto the count the service runs then, and is
live once that many are healthy.

## A running service's domain

Which domain a deployment serves is its caller's configuration, never the
record's. A Deploy routes its release's `domain` to the
public service (above: made with it, or step 7 once the service serves the
release). A running public service also moves to another domain, or answers at
other names for it, at once, with no release, by its owner's own action:
`moveDomain(adapter, record, needs, { domain, aliases })` (`domain.js`, `aliases`
none when left out) is refused `production_deploy_item_unknown` (404) when the
record holds no item for the Stack's public service,
`production_deploy_domain_move_unsupported` (409) by an adapter without
`takeDomain()` (Google Cloud's, AWS's), and `production_deploy_aliases_invalid`
(422) for names as a Deploy refuses them, before the provider is asked anything;
then the adapter's `ensureDomain()` for the domain and each name (the provider
project's domain covering it, added when none does) and `takeDomain(id, domain,
{ take: false, aliases })`, the same call step 7 makes, each under an
idempotency key of its own each time. The names reach the app's
`APP_REDIRECT_HOSTS` at the next Deploy. It
answers `{ service, domain }` and leaves the record unchanged. Never with
`take`: a name another App Service, a machine or a group of the project answers at
stays theirs, and mobilynet refuses it `409 name_taken`. On mobilynet the
service's routes become the names asked for alone, with no refresh; a name no
longer asked for keeps its route, sending to nothing, with its DNS target, and
a move back takes it again.

## The mobilynet adapter

`createMobilynetAdapter()` answers the engine in mobilynet's calls for one
mobilynet project and region: its offer (App Service instance sizes with their
list prices, the load balancer's, each resource kind's hosted app and sizes),
its inventory of App Services and hosted services with their labels, each
hosted service Vibe64 made with the links mobilynet holds of it (one `GET
/v1/hosted-services/{id}/links`, `hosted:read`, per such hosted service at
each read), the calls the steps make, and, from its region in `GET
/v1/regions` (any key), how many settings and secrets an App Service there
holds now (`serviceSettingsMax()`). The stand-in's regions say 199 each, and 49 for a
region with a host while its `olderHost` fault is on, which its settings
replace enforces too. Like mobilynet, the stand-in checks an App Service's
values against the release it runs or moves to at a settings replace, at what a
release brings and again once a refresh's release built (a refusal then fails
the refresh `validation_failed` before any of its instances starts): the count,
a value of the service's own on a name the release fixes or a link fills, and
each value against its declared setting (a secret only in secrets, of its type,
keeping the setting's `format`, which a release's intake checks too, with no
NUL). An instance's `internalUrl` is the port of the release it runs at its
internal name, as mobilynet's `factsOf` derives it. mobilynet calls the engine's labels **tags**: a create or
a change of an App Service or a hosted service sends them as `tags`, the
inventory reads each thing's `tags` as its labels, and a list asks for
`tag=name:value`. mobilynet refuses their previous name, `labels` in a body or
`label=` in a query, `422 validation_failed` under that name, and so does the
stand-in. A release by version brings settings, secrets and names to remove
as mobilynet main c3575399 does, and the stand-in answers it alike: a name a
link sets refused, checked at the call against the release while no other
refresh of the service is open, merged into the service's settings as its
refresh starts, the service's own only once that refresh succeeded, the same
Idempotency-Key answering again, and `services:manage` needed beside
`services:deploy`. The inventory gives each App Service's `app`, and
`releaseService` hands a service a `version` it is given (another service of
its build already has it) in place of uploading one, so a shared build is
uploaded and built once; the stand-in keeps an App Service's app fixed and
releases a version only of that app, as mobilynet does. mobilynet has no leases yet: an
adapter made without `leases: true` takes none, which is safe only while one
editor deploys an environment. mobilynet runs a release's task (main
`17340a6a`, its `docs/stages/release-tasks.md`), and the stand-in answers it as
mobilynet does: a declaration's `tasks` is `{ <name>: { command } }`, at most
10, a name of a lowercase letter then up to 39 lowercase letters, digits and
hyphens, a command as `start`'s, any other field refused; a create's `task`, a
release upload's `?task=` or a release by version's `task` names one (a
malformed name is `422` under `task`),
which that refresh runs once, after `build_passed` and before any instance, on
an instance of its own (rotation `task`: never in rotation, none of the
service's instances, listed with the removed ones once it ended) of what the
refresh moves to (release, settings, secrets and links' settings). A name the
release doesn't declare fails the refresh `release_task_not_declared` once it
built. The steps are `task_started` (its instance) at one pass, then
`task_succeeded` (its instance), or `task_failed` with the refresh failed
`release_task_failed`, `details: { task, instanceId, outcome }` (`failed`,
`timeout` or `machine_failed`) and a message naming the logs that hold its
output, nothing rolled out. The refresh's `task` is the name it was asked for,
or null, beside `held` (false). mobilynet gives no exit code or output: the
adapter's `readRefresh` reads the task from the steps and error as `task: {
name, state, instanceId, outcome }` (`asked`, `running`, `succeeded` or
`failed`), and its output is its instance's logs. Its instance is removed as
soon as it ends, its logs kept 2 days. The stand-in's `releaseTaskFails` fault
fails it (`true`, or `{ outcome, output }`, the lines its logs then hold), and
`services.taskInstances(id)` shows a service's task instances to a test.

The domain is a route's at mobilynet, as its stable domain target change
(designed 20 Nov, being built; the stand-in answers it already) makes it: a
route is its name's, and its `target`, the CNAME the owner adds once, is its
own region-free name (`rte-<id>.routes.<apps domain>`) whatever it sends to. An
App Service deleted, or no longer asking for the name, leaves the route kept,
sending to nothing (`waitingFor` `target`; mobilynet's offline edges answer the
name with a 503 page and keep its certificate renewing), and the next public
service asking for the name takes it, so a Deploy after Take offline answers at
the same name and DNS target. A name another App Service's route sends to is
refused `409 name_taken` with `{ host, routeId }` unless the service's route
entry says `take: true`, which moves it in one call; the routes API makes,
moves (`PATCH`, its id, name and target kept) or deletes any route. The adapter
lists each App Service's route names (`hosts`), makes a public service routed
at the domain and its other names (`aliases`), or with no route while `domain`
is null, and answers `takeDomain(id, domain, { take, aliases })` (one `PATCH
/v1/services/{id}` of its `routes`, the domain's and each other name's, each
with `take` where asked) and `domainRecords(domain)` in
the other adapters' shape, with `live`, `waitingFor` and `target`: mobilynet's
TXT (and a wildcard's challenge CNAME) while the domain is unverified, and the
CNAME of the name to its route's own name while it has a route, Offline too.
`target` is null where the route's target is not its own name (`rte-…`): a
mobilynet before that change answers its App Service's `svc-` name, which
changes with the service, so nothing tells an owner that it stays.

Its client also reads what mobilynet did, for a caller that shows it: a
refresh with its steps (`readServiceRefresh`: build started, passed or failed,
the release task started, succeeded or failed, each instance started, healthy,
joined or never healthy), a page of a service's logs (`readServiceLogs`, `GET
/v1/services/{id}/logs`, `services:read`, mobilynet main `17340a6a`) and a
build's own log. A logs page is its instances' lines merged in time order, of
every instance live or removed in the last 2 days (a release task's among
them), `only` those named or all `except` those (by name or id,
comma-separated; one it has no logs of is `422` naming it), the newest `lines`
(200, at most 1000) before `until` or a `before` cursor, or the oldest after an
`after` cursor, `unit` one service alone, `since` and `text` narrowing it. It
answers `{ instances, units, lines, before, after, more, readAt, operations }`
as mobilynet gives it: `202` with `lines` null while the reads from the
instances' hosts run, then `200` with each line `{ at, instance, name, unit,
text, error }` (`unit` the service, or `start` for a release task's, `error`
whether it reads as one), each secret's value masked as `[secret]`; a first
page is kept 30 seconds. The client refuses an option mobilynet's logs don't
take (`instance`, the shape before), naming `only`. And a build's own log
(`readBuildLog`, `GET /v1/builds/{id}/log`: `{ text, next, state, done }` from
byte `after`), which needs `vps:read` or `packages:publish`, scopes a key
holding only the engine's lacks. The stand-in answers each, an instance's
output as a test sets it (`services.setLogs`), its reads ending at the next
`advance()` (`standIn/serviceLogs.js`: STAND-IN ONLY, a line's time is when it
was first read or given, and a line is an error by its words alone), and a
build's own lines; its
`releaseBuildFails` fault, given `{ code, message }`, fails a build with that
reason, which the refresh names too, as mobilynet named a build whose output
passed its limit.

A build itself is read with `services:read` for an App Service's (`readBuild`,
`GET /v1/builds/{id}`, null when mobilynet has none by that id): its state
(`queued`, `building`, `succeeded`, `failed`), a queued one's `waiting` (`{
for, words, ahead, latestAt? }`, what it waits for in mobilynet's own words:
its project's earlier build, a build server holding its base, a free build
server, a retry, or being sent within seconds) and its `estimate` (`{
startsBy, endsBy, limitAt, words }`), which a host's Deploy log shows while a
refresh waits for it. A refresh's `build_started` step is its start, the build
asked for: the build may then wait before it runs. `endBuild` (`POST
/v1/builds/{id}/actions/end`, `services:deploy`) ends a queued build at once
(failed `cancelled`) and a running one when its host stops it; one that ended
is `409 invalid_state`. `abortServiceRefresh` (`POST
/v1/services/{id}/refreshes/{rid}/actions/abort`, `services:deploy`) ends a
queued refresh at once and makes one building or rolling `aborting`, which
mobilynet's next pass ends `aborted`, its new instances drained and the version
before kept; one that ended is `409 refresh_not_running`. `startServiceRefresh`
(`POST /v1/services/{id}/refreshes/{rid}/actions/start`, `services:deploy`,
mobilynet's M-B) starts a refresh asked `hold: true` (`createService`,
`releaseServiceVersion`): no longer `held`, step `started`, it rolls once its
build passed; one not held, or ended, is `409 refresh_not_held`, a refusal. A
refresh's view carries `held`; a service's view of its refresh does not. The
adapter's `refreshProgress()` and `stopRefresh()` use them to stop a Deploy
(Stopping a Deploy); a build mobilynet refuses to end leaves the refresh aborted all the
same, which the stop says. A refresh onto a release whose build failed builds
it again as it starts, as mobilynet's does (the stand-in, one whose build was
ended). The
stand-in answers each, and its `buildsWait` fault keeps a release's new build
`queued` with `waiting` words (its project's other build first, or the words,
`latestAt` and `startsBy` given) until it is off.

The client connects through its own dispatcher (undici's `Agent` and `fetch`,
unless a test gives its stand-in's fetch), whose lookup leaves out each of
mobilynet's addresses this machine has no route to, found as getaddrinfo finds
it (a UDP socket connected to the address is refused at once), and keeps them
all when it reaches none. Node tries a host's addresses in turn, giving up on
one still connecting after its attempt time (500 ms) and trying the next, so a
request of an editor too busy to see its connection in time went on to the
address it can't reach and failed at undici's connect timeout (10 s): on 23
Nov an editor on a machine with no IPv6 route said "mobilynet did not
answer: fetch failed" six times in 20 minutes of a Deploy, each read answered
at once when tried again. A failure names the connection's error ("fetch
failed (UND_ERR_CONNECT_TIMEOUT)").

For an owner looking at what a Deploy made, the adapter also reads a
resource's links (`listLinks`, each link's consumer and its connection's
plain fields: host, port, database, user, never a secret field) and its
backups (`backupsOf`, from `readHostedBackups`,
`GET /v1/hosted-services/{id}/backups`, `hosted:read`): the point-in-time
window its app's backups reach (`from`, `to`, null while it reaches the newest
point, `latest`), their failure while it lasts, and its machine's disk backups,
each with when it was taken and until when it can be restored, newest first.
`needFieldOf(kind, semantic)` (`needs.js`) names the link field each binding of
a resource is given (a database's or Redis's URL its derived `url`), or null for
a bucket's `driver`, which the release fixes. A `secrets` resource is
mobilynet's `secrets` interface, which its hosted `openbao-2` (OpenBao 2)
provides: each binding is the link's field of the same name (`url`, `mount`,
`path`, `roleId`, `secretId`, the one secret field, `transitMount`,
`transitKey` and `caCertificate`, the PEM of the hosted service's private CA,
which the container serve script exports whole), so every App Service linked
to it gets its own AppRole on the store; its path and transit key are its consumer's and need's (`make:
"consumer"`, `csm_` and 16 base32), the same for every link of theirs, so a
service linked again finds them. The stand-in's catalogue holds `openbao-2`
with its three sizes, `transit` as its transit mount, an `https://` url and
one stand-in CA certificate (`tests/server/secretsResource.unit.test.js` deploys one
through the steps). The stand-in answers a fresh
hosted service's backups as on with nothing restorable yet, and as a test sets
them (`hosted.setBackups`).

The adapter also hands a machine's app one signed prebuilt release
(`prebuilt.js`), as mobilynet's own tools do (`mn app release --prebuilt`, its
`docs/self-hosting.md` B3): an output built elsewhere (`output.tar`, its
`mobilynet.json` first, a build of `{ "output": ["."] }` alone), the manifest
naming the output's SHA-256 and size, its declaration's SHA-256 and the release
key's fingerprint (the SHA-256 of the key's SPKI DER, in hex), and the key's
Ed25519 signature of `mobilynet-release-v1\n` and the manifest's bytes, made
where the key is and pasted. `releasePrebuilt({ vps, app, output, manifest,
signature })` (`POST /v1/vps/{id}/apps/{app}/releases`, `vps:manage`) sends a
plain tar of `manifest.json`, `manifest.sig` (the signature, one line) and
`output.tar`, in that order, each member as mn's `tarMember` writes it, the
output streamed from its file, with `MobilyNet-Release: prebuilt` and the
output's SHA-256 and no Idempotency-Key (the same output again answers the
release it made); it answers `{ version, app }`, the app moving to the
release. A release mobilynet refuses (`422`) is a `prebuilt_refused` error
carrying mobilynet's `field` (`signature`, `manifest`, `upload`, `output`,
`declaration` or one of its fields) and its words, never tried again.
`readVpsApp({ vps, app })` reads a machine's app (null when the machine or the
app is none of the project's), `listVpsApps()` every app of the project's
releases on each machine not destroyed, `listReleaseKeys()` the project's
release keys (each `vps:read`), and `readReleaseManifest(bytes)` a manifest's
key, output and declaration. `listVpsApps()` reads mobilynet's one list of the
project's machines' apps (`GET /v1/projects/{p}/vps-apps`, `vps:read`, paged
by `after`, `limit` and `next`, each item `{ vps: { id, name, state, region },
app }`, a catalogue package's app among them, which the adapter leaves out), a
request a page of 100 apps: the signed release card's 3 machines cost 1 request
and 60 cost 1 (2 at 132 apps), where reading each machine's apps cost 4 and 61
(tests/server/vibe64DeployMobilynetPrebuilt.unit.test.js). A mobilynet before
that list answers it `404 not_found` naming no resource (its answer for a route
it has none of, "No such endpoint", `details: {}`): then the machines are
listed and each one's apps read as before, and a client that keeps its reads
doesn't ask for the list again for 5 minutes. A `404` naming a resource (a
project the key doesn't reach, `details: { resource: "project" }`) is thrown,
never read machine by machine. The stand-in names the resource of each `404`
as mobilynet does, answers a route it has none of as mobilynet does, and its
`noVpsAppsList` fault is a mobilynet before the list. Its sign requests (mobilynet's
`docs/sign-requests.md`, each `signatures:request`, a scope a project key can
hold) ask a release key's holder to sign on their own device:
`fileSignRequest({ key, manifest, name })` (`POST /v1/sign-requests`, `{ kind:
"release-manifest", key, project, subject, sha256, name }`, the manifest's bytes
in base64 and their SHA-256) files one, `readSignRequest(id, { wait, signal })`
(`GET /v1/sign-requests/{id}?wait=`, a long poll of at most 25 seconds, ended
early by `signal`) reads it (null once it is gone), and `cancelSignRequest(id)`
(`POST …/cancel`) cancels it; each answers `{ id, state, reason, matchCode,
expiresAt, signers: { registered, online }, signature }`, the signature once it
is approved. The stand-in (`standIn/machines.js`, and `releases.js` for the
checks) keeps a project's machines, their apps and its
release keys as a test adds them, checks a prebuilt release in mobilynet's
order and words (the signature against each of the project's keys, the
manifest's key, the header's SHA-256, the output's size and SHA-256, its
declaration and its build), and moves the app to it over two steps, or, with
its `switchBack` fault, switches the app back to the version it ran with the
check's failure as its `lastFailure`; `hostNotUpdated` answers `409
host_not_updated` in mobilynet's words, a refusal the client never tries again:
the machine's server takes a prebuilt release once mobilynet updates it, which
sending the output again doesn't hasten. Its sign requests
(`standIn/signRequests.js`) are filed, read and cancelled in mobilynet's
checks and words: the project's own (another's `404`), a release key of it that
the manifest names, at most 1 MiB, the SHA-256 sent; a match code, a number
from 10 to 99, and the six different numbers a signer shows; `waiting` until a code is picked (`chosen`, or
`refused` with `wrong_code`), `approved` once the signature verifies with the
signer's registered key (else `refused`, `signature_invalid`), `refused` by
the device, `expired` 10 minutes after filing, `cancelled`. Its controls stand
for the key's holder: `signers.add({ publicKey })`, `setOnline`, `revoke`, and
`signRequests.all()`, `subject(id)`, `choose(id, code)`, `sign(id,
signature)`, `refuse(id, reason)`. STAND-IN ONLY: `wait` answers at once, and
it has no signers' API.

## The Google Cloud adapter

`createGoogleAdapter()` answers the engine in Google Cloud's REST calls for one
Google Cloud project and region. Its client takes `{ baseUrl, credential }`:
with no `baseUrl` it calls each API at its own `googleapis.com` host, the
person's own project reached with their access token; with one, every API is
under that address, the same calls through a gateway in front of Google. The
credential is a token, or a source whose `token()` gives the token now and
`refresh()` a new one after Google refused the last.

- **Services.** A service runs on Cloud Run with its CPU always allocated and
  a fixed count of instances: a public one takes requests only from the
  external Application Load Balancer, an internal one only from the project's
  network, at its own `https` address (the inventory's `internalUrl`). A
  service with a sandbox allowance, or reached at each instance, is offered
  the machine types of `machineSizes` instead and runs as a regional managed
  instance group of Compute Engine machines: an instance template from the
  release's image, the service's own service account and network tag, and a
  startup script that runs the image with Docker on Container-Optimized OS,
  with the flags its sandbox needs (user namespaces, `/dev/fuse`), its
  settings, and the instance facts (`V64_INSTANCE_ID`, `V64_PRIVATE_ADDRESS`,
  `V64_WORK_DIR` and, reached at each instance, `V64_INSTANCE_URL`, the
  machine's internal DNS name), which reach the container alone, as on AWS
  below. A public group stands behind the same load
  balancer; an internal one behind an internal passthrough load balancer whose
  DNS name the services reaching it are given. A Cloud Run service's count is
  its own scaling, not its template's, so a count change makes no revision; a
  group's is its size. A machine leaving a group gets 30 seconds to finish the
  requests it has (connection draining on its backend service; Google's
  default is none), and Cloud Run drains its own. A new release, setting or
  machine type is a new template, and the group replaces its machines, the new
  ones first. A release that changes the service's health path is refused
  before it changes anything (`service_health_path_changed`): the group's one
  health check judges every machine of it, for autohealing and its load
  balancer, so moved as the group rolled it failed the machines still serving
  the old release before any new one was ready; keep the path, or take the app
  offline, then deploy to production. A service can't move between Cloud Run
  and machines in place either: take the app offline, then deploy to
  production. A rollout is the refresh the steps wait
  for: its id is the release it moves to, and it is `rolling` from the start,
  as Cloud Build built the image before it began, so a service is linked to its
  resources while it rolls (their credentials are in its settings already).
- **Reaches.** A firewall rule opens the reached machines' port to the
  reaching service: to its machines' tag, or, from Cloud Run, to the range of
  its deployment's own subnet that Cloud Run's Direct VPC egress leaves from,
  as that traffic carries no tag an ingress rule matches. Each deployment's
  Cloud Run services leave from a subnet of that deployment's own in the
  region (`vibe64-<region>-run-<digest of its deployment id>`, a /23, room for
  some 250 instances, kept with the network once made), so a rule lets in the
  reaching deployment's Cloud Run services and never another deployment's, nor
  anything else in the region. Each region's machines' subnet takes the first
  /20 of `10.64.0.0/12`, and each deployment's egress subnet the first /23,
  that no subnet of the project's one network, in any region, nor its private
  services range holds, as Google refuses overlapping ranges on one network.
  An internal Cloud Run service takes no rule; its invoker IAM is on, so Cloud
  Run checks the identity of every call, and only the accounts of the services
  whose Reaches name it hold its invoker role (`roles/run.invoker` on that
  service): given when the reaching service or the reached one is made, or the
  Reaches is added, and taken back when the Reaches goes or the reaching
  service is deleted. No other Cloud Run service or machine of the project's
  network, another deployment's included, calls it. A service reaching it
  sends its own account's identity token for the reached address (the
  `Authorization: Bearer` header, the token from the metadata server's
  `identity?audience=<that address>`): an app that calls an internal Cloud Run
  service without one is refused `403`. A public Cloud Run service keeps
  invoker IAM off, as the load balancer's visitors carry no Google identity.
  Before 24 Dec 2026 (security pass, findings 051-3 and 061-2) every Cloud Run
  service of a region left from one shared subnet, so a Reaches rule from Cloud
  Run let them all in, and an internal Cloud Run service took unauthenticated
  calls from anything on the project's network; no production caller had
  used the adapter yet.
- **Resources.** `postgresql` and `mysql` are Cloud SQL (PostgreSQL 16, MySQL
  8.4, Enterprise edition) on a private address of the shared network, with
  backups and deletion protection; Google Cloud runs no MariaDB, so the Plan
  names MySQL itself. Every service shares one login of a database, so each can
  use the tables another migrated. A `bucket` is Cloud Storage, private, reached
  through its S3-compatible API with an HMAC key of each service's own
  account, kept in a secret of its own (Google shows a key's secret once): a
  step cut short before that secret holds its key and is read by the account
  makes the key again, its secret first, and deletes the account's keys no
  secret names. `redis` is refused in the Plan with Google's reason (Memorystore for
  Valkey comes later), and so is `secrets` (Secret Manager speaks another API
  than OpenBao's). A resource's settings reach a service when it is made or
  handed a release (the release's declaration, kept beside its source, names
  what it needs), so its first instances start with them.
- **Secrets, logs and the domain.** Secret settings and credentials are Secret
  Manager's, read only by the service's account; logs go to Cloud Logging, a
  machine's account given log writing in the project's policy, read and
  written as version 3 so its conditional bindings are kept. A service
  deleted takes its secrets and its account's bucket keys first, while it
  still names its deployment, so taking the app offline again after a failure
  past them leaves none. The
  domain is a Certificate Manager certificate with a DNS authorisation, on the
  load balancer's address; `domainRecords()` gives the records the owner adds.
- **Images.** Cloud Build builds each service's image from its upload (the
  Containerfile `imageUpload()` adds) into Artifact Registry, once per upload;
  while a build runs, the step asks again at the next one, and a failed build
  fails the Deploy with Cloud Build's reason and log. The next Deploy of the
  same upload builds it again (a timeout or a failure of Google's own needs no
  change of source); a build tagged with the Deploy's release that started it
  is never started again by that Deploy.
- **Labels.** Everything a deployment makes carries Vibe64's labels where
  Google keeps them (Cloud Run services, instance templates, Cloud SQL
  instances, buckets, secrets). Google's label values take no `.`, so the item
  label is written `<kind>_<name>` and read back the same. A resource name
  another deployment or another Google customer holds is refused, never
  adopted. What every deployment of the project shares (the network, its NAT,
  the private services connection, the registry, the build bucket) is made
  once and never deleted by a step.
- **Prices.** The offer reads Google's list prices from the Cloud Billing
  Catalog in US dollars for the region, and refuses to price at all when a SKU
  it needs is missing. The load balancer's line is the forwarding rules'
  minimum; an internal group's load balancer and Cloud Storage's use are not in
  the Plan's price.

Cloud Run takes at most 1000 environment variables per container, each up to
32 KB, and refuses the names its container contract sets (`PORT`, `K_SERVICE`,
`K_REVISION`, `K_CONFIGURATION`) and any starting `X_GOOGLE_`, as its
documentation says (read 19 Nov 2026). The engine checks none of these yet, and
Production's own `PORT` is among a Cloud Run service's settings: unproven
against Google, since the stand-in takes it.

Google Cloud has no leases: the adapter takes none, safe only while one editor
deploys an environment. Its stand-in (`standIn.js`) answers every call the
adapter makes in Google's shapes, in memory, for the engine's tests.

## The AWS adapter

`createAwsAdapter()` answers the engine in AWS's calls for one deployment (the
record's `deploymentId`, app and environment) in one region of one AWS account.
Its client takes `{ region, credential }`: the person's own access key (or a
source of short-lived ones), each request signed in the client with Signature
Version 4; or a gateway's https address and a short-lived token, each request
sent to `<gateway>/<signing name>/<region>/<AWS host><path>` with the token and
no signature, the gateway signing it. A credential AWS calls expired is
refreshed once.

- **Names and tags.** Everything is named `v64-<the deployment id's last
  eight>-<part>`, so no two deployments' things meet, and carries Vibe64's tags
  (the item's, or `base.<part>` for what the deployment's services share). The
  inventory reads only what carries this deployment's tags; every call that
  changes a thing reads it first and refuses one found under its name that
  isn't tagged as this deployment's (`aws_not_ours`), as it refuses a bucket
  name another AWS account holds: its private names (Cloud Map's namespace)
  and log group among them, and a bucket this account holds untagged (in
  us-east-1 S3 answers a make of it as it answers a new one, so its tags are
  read first). What is found by name inside the deployment's own VPC or
  namespace (its security groups, a service's entry in the private names) is
  its own; the databases' subnet group is taken by its name alone, RDS
  refusing it at once when its subnets aren't the deployment's VPC's.
- **Network.** The deployment's own VPC with two subnets in two zones, an
  internet gateway, a free S3 gateway endpoint and interface endpoints for ECR,
  and no NAT gateway: each task and machine has a public address of its own for
  its way out, and its security group lets in only the load balancer and the
  services that reach it.
- **Services.** A service runs on Fargate as an ECS service in the
  deployment's cluster: a public one behind the deployment's Application Load
  Balancer, an internal one in the deployment's private names (Cloud Map), at
  `<service>.<names domain>`. A service with a sandbox allowance, or reached at
  each instance, is offered `machineSizes` instead and runs on whole machines
  of its own, an EC2 Auto Scaling group from a launch template on Amazon Linux:
  its user data (`machine.sh`) runs the image with Docker, privileged for the
  sandbox on a machine that is the service's alone, with its settings, each
  secret read from Secrets Manager at its version, and the instance facts
  (`V64_INSTANCE_URL` is the machine's private address); a second container,
  restarted by Docker, keeps the machine in the private names while the service
  runs. A machine tells Auto Scaling it is ready only once the service answers
  its health path. A release is a new task definition revision, which ECS rolls
  out and rolls back by its circuit breaker, or a new template version, which an
  instance refresh rolls in, the new machines ready before the old go; a count
  changes in place. A release that changes a public service's health path is
  refused before it changes anything (`aws_health_path_changed`): its target
  group's one health check judges what serves now and the new release alike;
  keep the path, or take the app offline, then deploy to production. The
  target group (`targetGroupOf` in `domain.js`, named after the service) is
  kept while it serves: an App Service made again beside the one it serves is
  refused another path the same way. Once the listener forwards to it no more
  (the app taken offline, or its public service deleted), it judges nothing,
  so the Deploy that makes the service again deletes it and makes it again
  when it asks another path or holds the other target type. A task or
  machine leaving the load balancer drains for its target group's
  deregistration delay, AWS's default of 300 seconds. A rollout
  is the refresh the steps wait for: its id (the create, release or change and
  the revision or version it moves to) is kept as the service's
  `vibe64-refresh` tag, and it is `rolling` from the start, as CodeBuild built
  the image before it began, so a service is linked to its resources while it
  rolls (their settings are in what it runs already). What a service runs
  (its image, settings and where each secret is) is kept in the releases
  bucket under its SHA-256, which the task definition's label and the
  template's user data name: a machine reads it as it starts and runs nothing
  if it isn't the one named. A machine's user data (16 KB at AWS) holds only
  the script and that place, so it doesn't grow with the settings; a Fargate
  task definition also carries the plain settings as its environment and each
  secret as a reference, so its 64 KB bounds them, and Secrets Manager's 64 KB
  bounds the secret that holds a service's secret settings (`ownSettings`),
  which only AWS checks, as the secret is written.
- **Reaches.** A security group rule opens the reached service's port to the
  reaching service's group; each database's group lets in the services linked
  to it.
- **Roles.** The build has the deployment's one role; each service has its
  own under `/vibe64/<short>/`, made as it is first given what it runs: its
  tasks' execution role (pull the deployment's images, write its logs) or its
  machines' role with their instance profile (the same, its own entry in the
  private names and the records of their hosted zone alone, its readiness, its
  own spec alone: an app on the machine's network reaches its credentials),
  each reading only the secrets its service
  runs (Production's secrets above), each by a pattern of its name
  (`arn:aws:secretsmanager:*:*:secret:<name>-??????`). IAM holds 10,240
  characters of a role's inline policies, so a service reads at most 48
  Production secrets (its own policy, its own secret settings and up to ten
  resources' secrets besides, each name at most 64 characters): more is
  refused before a Deploy changes anything, and a refresh whose read would
  pass its role's policies is `aws_secret_reads_too_many`, its read unwritten.
  IAM is eventually consistent, and ECS refuses a role, EC2 an instance
  profile, it doesn't see yet: a step that makes a role or an instance profile,
  or adds the role to it, is `aws_role_propagating`, tried again until 15
  seconds after IAM made it (its CreateDate), so nothing starts with one AWS's
  other services don't see. A deleted service's role reads nothing at once,
  unless a service made in its place runs with it; the role and its instance
  profile, which what stops still uses (Fargate's tasks send their logs with
  it, a machine leaves the private names with it), go once a Deploy is live
  and no service of the deployment has them, of either kind. The two roles
  every service shared before each had its own, each reading all of the
  deployment's secrets, stay while a service's running or starting revision
  (its PRIMARY or ACTIVE deployment's) or a group's current template uses
  them, and go, with the machines' instance profile, at the first live Deploy
  after none does. A Deploy taken offline leaves its services' roles, as it
  leaves the deployment's base, until a later Deploy is live.
- **Resources.** `postgresql` is RDS for PostgreSQL and `mysql` RDS for MariaDB
  (a standby copy is Multi-AZ), private, encrypted, backed up for 7 days, its
  login kept by RDS in Secrets Manager; deleting one takes a final snapshot. A
  `bucket` is private S3 with an IAM user whose key reaches that bucket alone,
  kept in Secrets Manager; a bucket that still holds files is not deleted.
  `redis` and `secrets` are refused in the Plan with their reasons.
- **Images.** CodeBuild builds each service's upload (the Containerfile
  `imageUpload()` adds) into the deployment's ECR, tagged with the upload's
  SHA-256, so the same upload is never built twice; while it builds, the step
  asks again at the next one, and a failed build fails the Deploy with its phase
  and reason.
- **Domain.** An ACM certificate validated by DNS on the load balancer, port 80
  redirecting to 443. Each Deploy waits up to 15 minutes for AWS to issue it,
  then fails naming the two records the owner adds (the validation record and
  the domain at the load balancer), which `domainRecords()` also gives.
- **Prices.** The offer reads AWS's list prices from the Price List API in US
  dollars for the region: Fargate per vCPU-hour and GB-hour, machines per hour
  with their 40 GiB root disk, a public IPv4 address for each, databases with
  their first 20 GiB, the load balancer by the hour with its public IPv4
  address in each of its two zones. The load balancer's line also carries the
  network every deployment has, as each has exactly one public service: the
  two ECR interface endpoints in each of the two zones, by the endpoint-hour.
  What is billed as used (capacity units, data through the endpoints, S3) is
  not in it. A price it needs that the Price List lacks refuses the offer,
  naming it.

A service's settings travel in its spec in the releases bucket. A machine's user
data names only that place, so EC2's 16 KB doesn't bound a machine's settings. A
Fargate service's plain settings are also in its task definition's environment,
its secrets as references, so ECS's 64 KB of task definition does bound them;
only ECS checks that, as the revision is registered.
No limit on their count or names is checked before a Deploy. A setting named as
one of `machine.sh`'s own words, `PATH` or the AWS CLI's (`AWS_ACCESS_KEY_ID`)
reaches the container alone: the script hands the settings to its `docker run`
only, and those the Docker CLI reads itself (`DOCKER_HOST`, `DOCKER_CONTEXT`,
`DOCKER_CONFIG`, `DOCKER_TLS_VERIFY` and the rest of `DOCKER_*`) through an env
file read from a pipe rather than its environment, unless a value holds a line
break, which an env file can't carry. Google's startup script does the same.

AWS has no leases: the adapter takes none, safe only while one editor deploys an
environment. Its stand-in (`standIn.js` and `standIn/`) answers every call the
adapter makes in AWS's three protocols and shapes, in memory, checking each
request's signature (or the gateway's token), for the engine's tests.

## A signed release

`signedRelease()` (`signedRelease.js`, the export `./signed-release`) releases
a Production the Stack's `- Signed release` line names, one call at a time,
each going as far as it can: building, waiting for the signature, handing over
or following. A release goes `building` → `signature` → `releasing` →
`following` → `live`, or `failed`, or `replaced` by a new start while it waited
for its signature; the record (`vibe64.signed-release-record.v1`, its newest 20
releases, each its name, commit, target `{ vps, app }`, key, the names of the
settings it sends (never their values), state, folder, manifest and output
`{ sha256, bytes }`, sign request, signature, version and message) is saved at each step through the caller's `save`, so a restarted
editor given it again waits again or goes on where it was. A record kept before
sign requests has no `request`, which reads as none.

A start (`{ commit, target, key }`) is refused before anything is built unless
the Stack has the line (`production_signed_release_unconfigured`), the commit is
a full hash, the target names a machine and an app and the key a fingerprint
(`_start_invalid`), the key is one of the project's release keys (`_key_unknown`,
the adapter's `listReleaseKeys`) and the machine runs that app of the project's
releases (`_target_missing`, `readVpsApp`, a catalogue package's app being
none); a release being handed over or followed refuses another (`_busy`).

A start may send `settings`, the Production Env's plain settings by name (the
owner's decision of 30 Nov 2026): at most 100, each a setting's name with text,
else `_settings_invalid` (`422`). Every secret is set at the provider, never in
Vibe64, and the provider's own marks decide which names are: before anything is
built, the adapter's `releaseSettingsProblem` judges them by the marks of the
release the app runs (`readVpsApp`'s `declaredSettings`, each `{ name, secret,
operatorOnly }`), refusing a secret (set in the app's settings at mobilynet,
`mn app set <machine> <app> --secret NAME=…`) or one the installation's operator
alone sets (`operatorOnly`, set only through `mng control restore --env`) with
`_settings_refused` (`422`), every such name in its own sentence and no value
in the words. A name the app's release doesn't declare isn't refused there: the
release built may add it.

Not yet: one writer per name between the settings a release sends and the
machine app's secrets. The check above judges a name by the release's marks
alone, so a secret the app holds at the provider under a name the release
doesn't mark secret (one an earlier release marked) is not seen, and a
Production Env entry under that name is sent and fixed. The fix lists the app's
secrets (`secretsOf({ vps, app })`) at the start of every signed release and
refuses a sent name held there, before anything is built; it waits until
mobilynet serves a machine app's secrets list, as a call to it now would fail
every signed release.

The host's runner (`build`) runs the line's command at the commit in a checkout
of its own, with `V64_COMMIT`, `V64_RELEASE_KEY`, `V64_RELEASE_SETTINGS` (the
settings sent as one JSON object by name, `{}` for none) and `V64_RELEASE_DIR`
(a folder it makes and answers), its output reported as it comes. What it
leaves is checked before anything waits for a signature: a `manifest.json` and
an `output.tar`, the manifest mobilynet's (`readReleaseManifest`), naming the
key chosen, and the output of the size and SHA-256 it names; with settings sent,
the output's declaration (`readReleaseDeclaration`: its first entry after the
root folder, `mobilynet.json`, of the SHA-256 the manifest names) must declare
each, not mark it secret or `operatorOnly`, and fix it as its `value` at exactly
the text given (a number or boolean as its text), so the release key signs the
settings with the rest and mobilynet takes each as the release's alone.
Anything else fails the release in words naming the fix, as a command that
fails does. The manifest the key's
holder signs is `manifestOf(record)`: `{ fileName, bytes, sha256 }`, its name the
app's and the commit's.

Where the host's key may file sign requests (`signRequests`), a build that
comes to wait for its signature asks the key's holder through one
(`fileSignRequest`, named after the release and the commit), kept as the
entry's `request` (`{ id, state, reason, matchCode, expiresAt, signers,
message }`); one the provider doesn't take is kept `failed` with its words, the
paste staying. `openRequestOf(record)` is the request while its holder may still
approve it (`waiting` or `chosen`). Each later call with `signRequests` and no
other input reads it (`readSignRequest`, waiting `wait` seconds at the provider,
ended early by `signal`): an unanswered read, or one the host ended, changes
nothing; approved, its signature is taken as a pasted one is and the release is
handed over in the same call; ended otherwise (refused on the device, the wrong
code, expired, cancelled, gone, or answered without a signature) it is kept with
words saying why, nothing signed; still open, a change of its signers is kept.
`askAgain` files a new request once the last ended or couldn't be filed
(`_asking` while one is open, `_cannot_ask` without `signRequests`, `_nothing`
with no release waiting). A paste cancels a request still open, as does a new
build replacing the release (best effort: one not cancelled ends by itself).
The code is never in a report.

A pasted signature is trimmed and must be an Ed25519 signature in base64 (88
characters), else refused before anything is sent (`_signature_invalid`, `422`);
with no release waiting for one, `_nothing` (`409`). Files gone or changed since
the build fail the release. Then the adapter's `releasePrebuilt` hands the
target that one release, the only write a signed release makes at the provider:
a refusal (mobilynet's `422`, its `409 host_not_updated`, or any answer not
worth repeating) fails it in the provider's words, sent once; no answer is sent again after backoff pauses, five times in a
call, then the call ends still releasing, to send it again at the next (the same
output answers the release it made). Following reads the app at each pause (a
read that fails is made again) until it runs the release (`live`), or isn't
moving to it any longer (its host switched it back: "Switched back to
<version>: <its lastFailure>"), fails or is gone, each `failed`; a machine that
needs a restart first is said once as a wait. A call ends after `maxReads`
reads, still following. Each call reports steps (`build`, `sign`, `release`,
`follow`), the build's output, its waits (`signature`, `signer`, `provider`,
`restart`) and its end
(`{ kind: "end", outcome }`).

## Implementation map

- `needsOfStack()` — the needs from the inspected Stack.
- `servicePackages()` — one mobilynet declaration per build (services built from one source share it) and the scripts.
- `buildLeadsOf()`, `sharedVersionOf()` — which services share a build, and the version one of them already has in a Deploy.
- `imagePackages()`, `imageUpload()` — the image per service, for container providers.
- `packArchive()` — the saved commit packed once with Vibe64's scripts, and the machine setup script at its root.
- `planOf()` — the Plan with verbs, drift, the quote, the quotas and its hash.
- `deploy()` — a whole Deploy, step by step, under the lease, stopped where `deployStopOf()` allows when asked.
- `takeDeployLease()` — the lease a Deploy holds (`lease.js`).
- `productionSecretsOf()` — the rules every provider's secrets share, around each adapter's `secretsOf()`.
- `missingSecrets()`, `ensureGenerated()`, `secretsHash()`, `maskingReport()`, `moveSealed()` — a Deploy's and a host's helpers for Production's secrets at the provider.
- `secretsBeforeDeploy()`, `secretsUnderLease()`, `secretsDeployed()` — what a Deploy given `secrets` does before its lease, under it, and once live.
- `takeOffline()`, `deleteResource()` — Take Production offline and Delete (`offline.js`).
- `domainStep()`, `addressChange()` — the domain routed to the public service, and its DNS target told once.
- `aliasesProblem()` — why the domain's other names can't be routed and given to the app, or "".
- `setInstances()` — how many instances a running App Service runs, set at its provider at once.
- `createMobilynetAdapter()` — the provider's side of the plan and steps.
- `createPrebuiltCalls()` — the mobilynet adapter's signed prebuilt release, its machines' apps, the project's release keys and its sign requests.
- `createStandInSignRequests()` — mobilynet's sign requests in the stand-in, and the controls standing for the key's holder and their device.
- `signedRelease()`, `manifestOf()`, `openRequestOf()` — a Production the Stack releases as a signed release, the manifest its key's holder signs, and the sign request they may still approve.
- `createGoogleAdapter()` — the same for Google Cloud; `createGoogleClient()` its REST client.
- `createAwsAdapter()` — the same for AWS; `createAwsClient()` its client.
