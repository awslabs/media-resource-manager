# Changelog

All notable changes to Media Resource Manager are listed here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). See
[Versioning and Releases](docs/DEVELOPMENT.md#versioning-and-releases) for what
makes a patch, minor or major release.

Each version lists changes under **Added**, **Changed**, **Fixed** and
**Security**. **Upgrade steps** lists what administrators must do when they
upgrade to that version; a version without it needs only a redeploy.

## [Unreleased]

### Fixed

- **Add Volume** no longer leaves a new EBS volume behind when it can't
  attach it. A device name that is already in use on the workstation is
  refused before any volume is created, and a volume whose attach still
  fails is deleted
  ([#189](https://github.com/awslabs/media-resource-manager/issues/189)).

## [1.8.0] - 2026-12-18

Scopes workstation access to the storage attached to each workstation,
gives each standalone workstation its own local administrator password,
matches workstation owners by their whole verified identity, limits storage
reads to administrators and to the users of attached workstations, and
rotates the DCV Session Manager broker API client automatically, with a
**Rotate broker credentials** button on the **DCV** page. The pipeline
template is the same as in 1.7.1. The regional hub code changed, so update
each hub after the deploy. The deploy and the hub Update don't replace the
DCV Connection Gateways or a running Session Manager, so DCV sessions stay
connected.

### Upgrade steps

- **Pipeline template changed: no.** Take the
  [quick path](docs/UPGRADING.md#quick-path): set `GitBranch` to the new tag,
  or start a build when `GitBranch` is `main`. The deploy takes about 20 to
  25 minutes longer than usual: it replaces the install script agent's
  AgentCore runtime (it gets a new runtime ID and a new log group
  `/aws/bedrock-agentcore/runtimes/<runtime ID>-DEFAULT`), and the old
  runtime's deletion takes most of that time.
- No action needed for Mountpoint for S3 storage. The deploy grants each
  storage that is attached to a workstation with **Auto mount** on, so
  existing mounts keep working. While the Dcv-Infrastructure stack updates,
  open Mountpoint for S3 mounts can return access errors for a few minutes,
  so avoid writing to them during the deploy.
- Mountpoint for S3 grants are held in up to 4 customer managed policies
  on the workstation instance role, which then has at most 7 managed
  policies (IAM allows 10 by default). Their total size limits how many
  attachments a deployment can have. A storage without a prefix takes
  about 310 to 380 characters, depending on the bucket name length, plus
  24 per workstation it is attached to; a storage with a prefix takes about
  470 plus 48 per workstation. The 4 policies hold about 24,000 characters.
  For example, with 30-character bucket names and no prefixes:

  | Workstations per storage | Storages |
  |---|---|
  | 1 | 76 |
  | 10 | 44 |
  | 25 | 24 |
  | 50 | 16 |

  One storage can be attached to up to about 240 workstations (about 117
  with a prefix). When there is no room left, the mount request fails with
  "Mountpoint for S3 access is full" in the S3 mount manager log and in the
  console, and that storage gets no grant. Storages that already have a
  grant keep it. Switch **Auto mount** off where it is not needed to free
  room. If the deploy finds more existing attachments than fit, the
  Dcv-Infrastructure stack update fails and rolls back.
- FSx for Windows on standalone workstations: the deploy creates the
  `MRM-FsxShare` domain user (AdMode `managed`) and rewrites the SMB mount
  secret of every Windows workstation that has storage attached, so its
  mounts use that account, and sends running workstations the current
  logon script. Stopped standalone Windows workstations get the new secret
  at once and the current logon script at their next start; in a regional
  hub Region, at their next start from the console (this also replaces any
  logon script from a release before 1.6.0). Domain-joined workstations are
  unchanged.
- At that first start the previous logon script can still run once at the
  automatic sign-in while the new one is being written; it is replaced
  right after, and the account rotation below sets a new password for the
  account it used.
- AdMode `connector`: to keep FSx for Windows mounts on standalone
  workstations, create a domain user in your directory with access to the
  FSx for Windows shares only (not a member of an administrators group),
  store `{"username": "...", "password": "..."}` in Secrets Manager, and
  pass its ARN as `AdFsxShareAccountSecretArn` (for example in
  `MRM_PARAM_OVERRIDES` on the next build). Without it, standalone
  workstations don't mount FSx for Windows storage, and the mount log says
  that no FSx share account is configured.
- After the upgrade, rotate the account that standalone workstations used
  for FSx for Windows mounts before, if a standalone Windows workstation
  has ever had FSx for Windows storage attached:
  - AdMode `managed` (ResourceAdmin):
    1. Put a new password in the `password` field of the secret
       `/<ProductName>/Identity/ResourceAdminActiveDirectoryLoginCredentials`.
    2. Invoke the `<acronym>-resourceadmin-password-refresh` function once
       (Lambda console, **Test**, any event); it sets ResourceAdmin's
       password in the directory to the stored value.
    3. For each FSx for Windows file system, give FSx the new password:
       `aws fsx update-file-system --file-system-id <id>
       --windows-configuration
       "SelfManagedActiveDirectoryConfiguration={UserName=ResourceAdmin,Password=<new password>}"`.
    4. Update the password of any DataSync SMB location that uses
       ResourceAdmin.
    5. Review the members of `AWS Delegated Administrators` and recent
       directory changes.
  - AdMode `connector`: change the service account's password in your
    directory, update its secret (`AdServiceAccountSecretArn`), and give
    the new password to each FSx for Windows file system and DataSync SMB
    location that uses it, as in steps 3 and 4.
- FSx for ONTAP: the deploy applies the new access rules to every existing
  ONTAP volume (NFS export rule and SMB share access). Linux and macOS
  workstations it is attached to with **Auto mount** on keep their mounts.
  A Linux or macOS workstation that mounts a volume it isn't attached to
  with **Auto mount** on loses access; attach the storage to it in the
  console with **Auto mount** on. Existing volume permissions and
  files are not changed. ONTAP storage in a regional hub Region gets the
  rules after its hub **Update**: the regional hub code changed
  (fingerprint `f93d694ac8457a5d`), so **Regions** offers one.
- FSx for ONTAP: root on a workstation maps to an unprivileged user on
  the volume. A script that changes ownership or writes files owned by
  other users as root over NFS needs to run as the file owner instead.
- FSx for ONTAP volumes created before this release keep the mode and
  owner of their root directory. Root on a workstation maps to UID 65534,
  so it can't change them with `chmod` or `chown`. Check them on an attached Linux
  workstation with `stat -c '%a %u %g' <mount path>`. If Linux or macOS
  users need to create files at the volume root and it isn't writable for
  them (for example `755 65534 65534`), set it to 1777 (anyone with access
  creates files; only a file's owner removes it) from a host in the VPC
  that reaches the SVM management endpoint, with the `vsadmin` password
  from the secret `/<ProductName>/Storage/<storageId>/OntapAdminCredentials`:
  `ssh vsadmin@<SVM management DNS name>`, then
  `volume modify -volume <SVM name>_vol1 -unix-permissions 1777`. Volumes
  created with this release start with a 1777 root owned by UID 65534.
- SMB access to FSx is not tied to attachments: Windows workstations mount
  an FSx for ONTAP volume with that volume's one SMB user, and standalone
  workstations mount FSx for Windows with the one FSx share account.
  Detaching a storage removes the workstation's mount and its copy of the
  credentials, but does not revoke the SMB user's or the share account's
  access. NFS access follows the attachments (see **Security**).
- Regional hubs: run **Update** on the **Regions** page for every hub right
  after the deploy, so hub workstation roles, security groups and setup
  documents get the changes described under **Security** (fingerprint
  `f93d694ac8457a5d`). Until a hub is updated, creating or starting a
  standalone Windows workstation in its Region fails at the auto-login
  step, because the hub's auto-login document takes the new secret ARN
  parameter only after the **Update**. Start the workstation again after
  the **Update**.
- The DCV Session Manager API client is rotated automatically: once in the
  primary Region during the deploy that brings this release (after the
  workstation stacks), and in each regional hub Region during the hub
  **Update** after it. Later deploys don't rotate the primary Region again;
  a hub rotates again on each **Update** that changes the hub code, and
  administrators can rotate every Region at any time with **Rotate broker
  credentials** on the **DCV** page. The regional hub permissions boundary
  (`<ProductName>-RegionalHub-Boundary`) allows Run Command with
  `AWS-RunShellScript` only on the hub's own Session Manager instances, for
  the rotation function. A rotation registers a new
  client on the broker, stores it in the Region's
  `/<ProductName>/DCV/SessionManager/ClientId`, `ClientPassword` and
  `ClientName` parameters, checks that it gets a token, and then unregisters
  the other active clients. Connected sessions stay connected. Check the
  result on the **DCV** page under **Broker API credentials** (one row per
  Region), or in the parameter
  `/<ProductName>/DCV/BrokerClientRotation/LastResult` of each Region.
  - `rotated`: done. A message about clients that are still active means
    the new client works but those old ones need `unregister-api-client`
    (step 4 below).
  - `skipped`: the broker was not reachable through Systems Manager, its
    setup had not finished, or more than one broker was in service. Click
    **Rotate broker credentials** on the **DCV** page when the broker is
    back, or rotate by hand.
  - `failed`: the old clients are kept, so the console keeps working.
    Check the `<acronym>-broker-client-rotation` log (primary) or the
    `<acronym>-regional-broker-client-rotation` log in the hub Region, then
    click **Rotate broker credentials** again.
- To rotate by hand, on the Session Manager instance of the Region (connect
  with Session Manager):
  1. `sudo -u root dcv-session-manager-broker describe-api-clients` lists
     the clients. Note the `id` of each active one.
  2. `sudo -u root dcv-session-manager-broker register-api-client
     --client-name client-$(hostname)-$(date +%s)` registers a new client
     and prints its `client-id` and `client-password` once.
  3. Store them in that Region's parameters
     `/<ProductName>/DCV/SessionManager/ClientId` (String),
     `/<ProductName>/DCV/SessionManager/ClientPassword` (SecureString) and
     `/<ProductName>/DCV/SessionManager/ClientName` (String) with
     `aws ssm put-parameter --overwrite`. MRM's functions read them on every
     call. Check that the console still connects to a workstation in that
     Region.
  4. Unregister each old client:
     `sudo -u root dcv-session-manager-broker unregister-api-client
     --client-id <old id>`.
- Native Cognito users need a verified email address. The API accepts a
  native user's sign-in only when the user's `email_verified` attribute is
  `true`; other users can sign in but every API call returns 401. Users
  created through `AdminEmails` or the `AdminOnboardingCommands` stack
  output are verified. Users created another way, for example in the
  Cognito console without **Mark email address as verified**, may not be.
  Federated users (SAML or OIDC) and AD sign-ins are not affected. Before
  the deploy, list the native users that are not verified:
  `aws cognito-idp list-users --user-pool-id <user pool ID> --query
  "Users[?(Attributes[?Name=='email_verified'].Value | [0]) != 'true' &&
  !(Attributes[?Name=='identities'])].[Username,UserStatus]" --output text`.
  After you confirm that the address belongs to the user, mark it verified:
  `aws cognito-idp admin-update-user-attributes --user-pool-id <user pool ID>
  --username <Username> --user-attributes Name=email_verified,Value=true`
  (or **Mark email address as verified** on the user in the Cognito
  console). The user signs in again afterwards.
- The deploy updates the existing Cognito user pool in place (setting
  `UserAttributeUpdateSettings`). When a user changes their email, the
  verified address stays in use until they enter the code sent to the new
  one.
- A Cognito user is federated when their token carries Cognito's
  `identities` claim. With an external user pool (`SsoUserPoolArn`), native
  users whose username is not their `sub` and contains `_` are known by
  their verified email, like other native users; assign their
  workstations to that email.
- The **Users** page and user details show a Cognito user as an
  administrator when the API treats them as one: a member of the admin
  group (`/<ProductName>/Auth/AdminGroupName`) in the user pool, or a
  federated user whose identity provider maps them to it. A user shown as
  an administrator only because of a `custom:isAdmin` value is shown as a
  user; if they should be an administrator, add them to the admin group
  in the user pool.
- Workstation access checks compare the whole assignee id with the
  signed-in user's id, ignoring case: the email for native Cognito users,
  the Cognito username (`<provider>_<id>`, as the **Users** page lists it)
  for federated users, and the user name for AD sign-ins. A federated
  Identity Center user also matches a workstation assigned to the bare
  email, as the Identity Center sync assigns it. A workstation assigned to
  another form (for example `jdoe@corp.example` for the AD user `jdoe`, or
  a bare email for a federated user of another provider) does not show for
  that user and does not connect; edit the workstation in the console and
  pick the user from the list.
- The primary Region checks workstation ownership before it passes a
  connect request to a regional hub, so hub workstations get the checks
  above with the deploy. The hub **Update** (see above) brings the hub's
  own copy of the DCV session function to the same code.
- Standalone workstations get their own local administrator password (see
  **Security**). New workstations get one when they are created. An
  existing standalone Windows workstation gets one at its next start from
  the console, which runs the auto-login setup again. To give a running
  standalone Windows workstation its own password without a restart,
  invoke the `<acronym>-autologin-configure-windows` function once with
  `{"instanceId": "<instance ID>", "region": "<Region>"}` (Lambda console,
  **Test**) and check that the `<ProductName>-Windows-AutoLoginConfigure`
  command succeeds in Run Command. The user's open session stays signed
  in. Domain-joined workstations are unchanged.
- Existing Linux and macOS workstations keep their current default user
  password. Their security groups allow only DCV traffic in, which
  authenticates with Session Manager tokens, not that password. Recreate a
  Linux or macOS workstation to give it its own password.
- When every standalone Windows workstation has its own password, set a
  new value for the product-wide secret
  `/<ProductName>/Workstation/StandaloneAdminPassword`, which no workstation
  reads now:
  `aws secretsmanager put-secret-value --secret-id
  /<ProductName>/Workstation/StandaloneAdminPassword --secret-string
  "$(aws secretsmanager get-random-password --password-length 32
  --exclude-punctuation --query RandomPassword --output text)"`. A later
  release removes the secret and its parameter.
- A workstation's admin password secret can be read only by that
  workstation, administrators included. Use Session Manager for
  administrator access to a workstation.

### Added

- Automatic rotation of the DCV Session Manager broker API client in each
  Region (see **Upgrade steps** and **Security**). The **DCV** page shows a
  **Broker API credentials** card to administrators, with the last
  rotation in each Region and a **Rotate broker credentials** button that
  rotates every Region now.
- `scripts/check-hosted-template.sh` compares the template behind the README
  **Launch Stack** buttons with `scripts/deploy-pipeline.yaml` and prints
  `MATCH` or `MISMATCH` with both SHA-256 values. `scripts/release.sh` says
  when a release changed the pipeline template and the hosted copy needs an
  upload, and `releases.json` records each release's
  `pipelineTemplateSha256`. See
  [Versioning and Releases](docs/DEVELOPMENT.md#versioning-and-releases).

### Fixed

- A Windows workstation created from a **(Latest)** Windows Server image is
  named for that image's version, for example `windows-server-2025-base-0001`
  for Windows Server 2025
  ([#175](https://github.com/awslabs/media-resource-manager/issues/175)).

### Security

- The workstation instance role denies S3 access to the product's own
  buckets: the console website and its logs, the Image Builder uploads and
  logs, the load balancer and media access logs, the Bedrock logs, the
  regional hub templates and the CDK assets bucket.
- Workstation roles are scoped to the storage attached to each workstation.
  Each Mountpoint for S3 storage gets a grant that allows its bucket and
  prefix only to the workstations it is attached to with **Auto mount** on.
  The grants are packed into the policies `<ProductName>-WorkstationS3-1`
  to `-4` under the IAM path `/<ProductName>/workstation-s3/`. Read-only
  storage gets read access only, and delete access follows **Allow delete**.
  The grants change when **Auto mount** is switched on or off and when a
  workstation is deleted, and a storage that no workstation uses has no
  grant. A mount request for a storage that is not attached to the
  workstation with **Auto mount** on returns an error, and the console
  shows mount errors after saving storage settings.
- FSx for Windows mounts on standalone workstations use a dedicated share
  account: a domain user that is not an administrator (`MRM-FsxShare` in
  AdMode `managed`, `AdFsxShareAccountSecretArn` in AdMode `connector`).
  The SMB mount secret of a workstation holds only that account and the
  ONTAP SMB user, and the SMB mount manager can read only those secrets.
  MRM sets the share account's password to its stored value every 30 days,
  as for ResourceAdmin.
- NFS access to an FSx for ONTAP volume is limited to the workstations it
  is attached to: its NFS export rule allows only the private IPs of the
  Linux and macOS workstations it is attached to with **Auto mount** on (a
  workstation keeps its private IP across stop and start), and the rule
  changes when **Auto mount** is switched on or off, on detach and on
  workstation delete. A volume with no such workstation allows no NFS
  client. Root on a workstation maps to an unprivileged user
  (UID 65534) on the volume. SMB access uses one SMB user per volume: the
  SMB share grants access to that user, and the user's access is not
  revoked when the storage is detached from a workstation.
  A new volume's root directory is owned by UID 65534 with mode 1777.
- Workstation roles have no grant on product parameters; workstation setup
  gets what it needs as document parameters. The Windows and Linux
  workstation role, the macOS workstation role and the regional hub
  workstation role deny reading the DCV Session Manager API client
  parameters (`/<ProductName>/DCV/SessionManager/Client*`) in every Region;
  those are read by MRM's functions that call the Session Manager API.
- MRM rotates the DCV Session Manager API client of the primary Region on
  the deploy that brings this release and of a regional hub on each hub
  **Update** that changes the hub code, and administrators can rotate every
  Region from the **DCV** page (**Rotate broker credentials**). The
  rotation functions
  (`<acronym>-broker-client-rotation` and, in each hub,
  `<acronym>-regional-broker-client-rotation`) may run commands only with
  `AWS-RunShellScript` and only on the instances of that Region's Session
  Manager Auto Scaling group. The new client's password is written to its
  parameter on the broker and is not in the command output, the function
  log or the stored result. Automatic rotation expects one Session Manager
  broker per Region, as deployed.
- Each standalone workstation has its own random local administrator
  password (Windows `Administrator`, Linux `ubuntu` or `rocky`, macOS
  `ec2-user`), set when the workstation is created and, on Windows, at
  every start. It is stored in the secret
  `/<ProductName>/Workstation/<instanceId>/AdminPassword` in the primary
  Region, whose resource policy lets only that workstation read it, and
  the secret is deleted with the workstation. Workstation roles read only
  their own per-workstation secrets (`.../<instanceId>/AdminPassword` and
  `.../<instanceId>/SmbMount`), not
  `/<ProductName>/Workstation/StandaloneAdminPassword`.
- Workstation security groups in the primary Region and in regional hubs
  allow no inbound SMB (TCP 445). Workstations reach FSx for Windows and
  FSx for ONTAP SMB shares over outbound connections.
- The API identifies a native Cognito user by their email only when
  Cognito has verified it, and the user pool keeps the verified email in
  use while a change to it waits for confirmation. A Cognito user is
  federated only when their token carries Cognito's `identities` claim; the
  form of the username does not decide it.
- Every update of the Cognito app client sets the attributes users can
  change themselves to `email`, `given_name` and `family_name`. The CORS
  updater and the Okta, IAM Identity Center and Microsoft Entra ID SAML
  setup scripts carry the client's other current settings through
  (UpdateUserPoolClient replaces all of them). The **Users** page and user
  details take a user's administrator status from Cognito group
  membership, as the API does, not from `custom:isAdmin` or a native user's
  `custom:groups`.
- Workstation ownership checks (connect, the session connection check,
  Keep Alive and the workstation list) compare the whole user id, ignoring
  case. The only alias is the bare email for a federated Identity Center
  user.
- For a user who is not an administrator, a new DCV session's owner is the
  workstation's default operating system user and its name is the user's
  name; the `owner` and `sessionName` fields of the request are not used.
  The session owner is URL-encoded in Session Manager API paths.
- A regional hub create or update copies the hub Lambda code only into a
  `<acronym>-lambda-assets-<account>-<Region>` bucket that this account
  owns: every call to the bucket names the account as its expected owner,
  and the create or update stops with an error when the bucket belongs to
  another account or is in another Region. The template generator's access
  to these buckets and the hub CloudFormation role's read of the hub
  Lambda code are limited to buckets this account owns.
- The storage list (`GET /storage`) is for administrators only, like the
  storage write routes. Storage details (`GET /storage/{id}`) answer an
  administrator, and a user for a storage attached to one of their
  workstations with its ID, name and type only; other IDs get 403.
- The Step Functions task token of an install script generation is
  redacted in the `invoke-agentcore-with-token` log and is not part of the
  install script agent's model prompt; the agent's callback uses the token
  of the current invocation.
- Dependencies: Vite 8.4.4 for the console build, and glob 14.0.9 and
  minimatch 11.0.17 for the test tooling (npm `overrides` in
  `package.json`).

## [1.7.1] - 2026-12-09

Changes how the `<acronym>-workstation-api` function routes requests and
checks access. The pipeline template and the regional hub code are the same
as in 1.7.0, so the upgrade is a rebuild and regional hubs don't need an
**Update**.

### Upgrade steps

- **Pipeline template changed: no.** Take the
  [quick path](docs/UPGRADING.md#quick-path): set `GitBranch` to the new tag,
  or start a build when `GitBranch` is `main`.
- Regional hubs don't need an **Update**. The regional hub code fingerprint
  (`lib/regional-hub-version.ts`) is the same as in 1.7.0
  (`6574a02237442ced`), so **Regions** doesn't offer one after the deploy.
- The deploy doesn't replace the DCV Connection Gateways, so DCV sessions
  stay connected.
- After the upgrade, review AWS CloudTrail `TerminateInstances` events in
  the primary Region whose caller is the role session of the
  `<acronym>-workstation-api` function (for example `mrm-workstation-api`),
  and check that the workstation list in the console matches your EC2
  instances.

### Security

- The `<acronym>-workstation-api` function serves only the routes API
  Gateway sends it (Keep Alive, settings, instance types and domains) and
  matches each request on its exact method and path. Any other request
  returns 404. The function applies the administrator check before it runs
  a route's handler: every route except Keep Alive, `GET /settings`,
  `GET /settings/instance-types` and `GET /instance-types/catalog` needs an
  administrator. A Keep Alive set or cancel request for a workstation that
  isn't assigned to the caller returns the same 404 as an unknown
  workstation (before, 403). Unused workstation handlers are removed from
  this function; `<acronym>-workstation-manager` serves the workstation
  routes. The function is packaged with the shared Lambda code, so its
  handler is `workstation-api/index.handler`.

## [1.7.0] - 2026-12-08

Adds a native client protocol override for one workstation or one user, a
check after a native client link opens with **Retry over TCP**, and
`scripts/upgrade.sh` with release metadata in `releases.json`. Fixes DCV
Session Manager setup when the instance restarts during its first boot. The
pipeline template is the same as in 1.6.2. The regional hub code changed, so
update each hub after the deploy. The deploy and the hub Update don't replace
the DCV Connection Gateways, so DCV sessions stay connected.

### Upgrade steps

- **Pipeline template changed: no.** Take the
  [quick path](docs/UPGRADING.md#quick-path): set `GitBranch` to the new tag,
  or start a build when `GitBranch` is `main`.
- After the deploy finishes, open **Regions** in the MRM console and click
  **Update** on each regional hub. The regional hub code fingerprint
  (`lib/regional-hub-version.ts`) changes to `6574a02237442ced`. The hub
  Update brings in the native client connection check
  ([#166](https://github.com/awslabs/media-resource-manager/pull/166),
  [#170](https://github.com/awslabs/media-resource-manager/pull/170)) and the
  Session Manager setup and health check change
  ([#161](https://github.com/awslabs/media-resource-manager/pull/161)).
- The deploy and the hub Update don't replace the DCV Connection Gateways or
  a running Session Manager, so DCV sessions stay connected. New Session
  Manager instances get the new setup script. The Session Manager Auto
  Scaling groups use ELB health checks from this release, so a Session
  Manager that fails its target group health checks after the deploy or hub
  Update is replaced.
- No action needed for the native client protocol override. With no override
  set, connections use **Settings → Session Management → Native client
  protocol** as before.

### Added

- Administrators can set the native client protocol for one workstation
  (workstation details) or one user (user details): **Default**, **QUIC
  (UDP)** or **TCP (WebSocket)**. An override wins over **Settings → Session
  Management → Native client protocol**. When the workstation and the user
  both have an override and they differ, TCP is used. With no override set,
  connections use the Settings value as before, and an override stays as set
  when the Settings value changes. `POST /dcv` `create-session` returns the
  resolved `nativeClientTransport`, and the console builds the native client
  link from it. The user setting is
  `GET`/`PUT /users/{id}/native-client-transport`, and the workstation
  setting is `nativeClientTransport` in `PUT /workstations/{id}`; both are
  admin-only and accept `quic`, `websocket` or `null`.
  ([#164](https://github.com/awslabs/media-resource-manager/pull/164),
  [#138](https://github.com/awslabs/media-resource-manager/issues/138))
- After the console opens a native client link over QUIC, it checks whether
  a client connected to the session. When none has after about 20 seconds, it
  shows "The DCV client didn't connect" with **Retry over TCP**, which opens
  the same session over TCP, and short troubleshooting tips. The message
  closes if the client connects later. The check uses the new `POST /dcv`
  action `get-session-connections`, which returns the connection count of one
  session on the caller's own workstation (owner or admin). For workstations
  in a regional hub, the check runs after the hub's next **Update**; until
  then the console shows no message, as before.
  ([#166](https://github.com/awslabs/media-resource-manager/pull/166),
  [#139](https://github.com/awslabs/media-resource-manager/issues/139))
- `scripts/upgrade.sh <tag>` upgrades an installation with one command, in
  CloudShell or a local shell, with the caller's own credentials. It finds
  the pipeline stack (or a `deploy.sh` clone with `--clone`), reads the
  release metadata of every release up to the target, and picks the quick or
  full path. It shows the plan (hubs that will need **Update**, possible DCV
  session disconnects, admin actions) and asks before it changes anything.
  It saves the stack's parameters and template for a rollback, shows the
  change set and asks again, follows the build, and lists the regional hubs
  to update with the console steps. `--dry-run` shows the plan and makes no
  changes. See
  [Upgrade with the script](docs/UPGRADING.md#upgrade-with-the-script).
  ([#165](https://github.com/awslabs/media-resource-manager/pull/165),
  [#140](https://github.com/awslabs/media-resource-manager/issues/140))
- `releases.json` describes each release from v1.4.0 on: whether the
  pipeline template changed, the regional hub fingerprint, whether hubs need
  an update, whether DCV sessions disconnect, whether an admin must act, and
  short upgrade notes. `scripts/release.sh` fills in the computed fields with
  `scripts/release-metadata.js`.
  ([#165](https://github.com/awslabs/media-resource-manager/pull/165),
  [#140](https://github.com/awslabs/media-resource-manager/issues/140))

### Fixed

- The console checks every native client connect, QUIC and TCP, with the DCV
  server's connection count (`get-session-connections`). A client that
  connects shows nothing, also when macOS opens the client window behind the
  browser. When no connection reaches the workstation after about 20 seconds,
  the console shows one banner at the top of the page, "The DCV client didn't
  connect to <workstation>", with **Download the DCV client**, **Connect in
  browser** when browser sessions are on, and **Retry over TCP** for a QUIC
  session. Troubleshooting tips sit behind **More help**. The banner can be
  closed, and it closes by itself when the client connects within the next
  40 seconds. When the check can't run, for example for a regional hub
  before its next **Update**, the console shows nothing. The **DCV client
  didn't open** dialog, which relied on the browser window losing focus, is
  removed.
  ([#170](https://github.com/awslabs/media-resource-manager/pull/170),
  [#69](https://github.com/awslabs/media-resource-manager/issues/69))
- DCV Session Manager setup finishes when the instance restarts during its
  first boot, for example when patch automation reboots it as soon as it
  registers with Systems Manager. The setup script
  (`user-data/session-manager-install.sh`) copies itself to cloud-init's
  per-boot folder and runs again on each boot until it has stored the API
  client parameters, then writes a done marker and stops running. A rerun
  reuses the API client it already registered, which it keeps in a
  root-only file (mode 0600) until the parameters are stored, then deletes.
  The broker is enabled only when setup has finished. A failed download,
  package install, broker start, registration or parameter write stops
  setup with an `ERROR` line in `/var/log/dcv-session-manager-install.log`
  and stops the broker. The Session Manager Auto Scaling groups in the
  primary stack and the hub template use ELB health checks with a 1,800 s
  grace period, so they replace an instance whose setup failed. Before, a
  restart during setup left the API client parameters missing, and creating
  a workstation failed at the DCV readiness step. A running Session Manager
  isn't replaced on upgrade; new instances get the change. Regional hubs
  get it when you **Update** them.
  ([#161](https://github.com/awslabs/media-resource-manager/pull/161),
  [#84](https://github.com/awslabs/media-resource-manager/issues/84))

### Security

- The console uses `react-router` and `react-router-dom` 7.18.7.
  ([#169](https://github.com/awslabs/media-resource-manager/pull/169))
- The root `package-lock.json` pins the development dependency
  `cross-spawn` at 7.1.2.

## [1.6.2] - 2026-11-29

Fixes for `cdk synth` without an AWS account, the `delete-stacks.sh`
teardown and console errors on the **Users** page and the **Dashboard**.
Cognito sign-ins last up to 12 hours, matching AD sign-ins. The pipeline
template and the regional hub code are the same as in 1.6.1, so the upgrade
is a rebuild.

### Upgrade steps

- **Pipeline template changed: no.** Take the
  [quick path](docs/UPGRADING.md#quick-path): set `GitBranch` to the new tag,
  or start a build when `GitBranch` is `main`.
- Regional hubs don't need an **Update**. The regional hub code fingerprint
  (`lib/regional-hub-version.ts`) is the same as in 1.6.1, so **Regions**
  doesn't offer one after the deploy.
- The deploy doesn't replace the DCV Connection Gateways, so DCV sessions
  stay connected.
- No action needed for the Cognito sign-in limit below. Refresh tokens
  issued before the upgrade keep the lifetime they were issued with (30 days
  by default), so users who are signed in when you upgrade can stay
  signed in until that token expires. Their next sign-in lasts up to
  12 hours. ([#167](https://github.com/awslabs/media-resource-manager/pull/167))

### Changed

- Cognito sign-ins now last up to 12 hours, matching Active Directory
  sign-ins; after that, users sign in again. The console's Cognito app
  client issues refresh tokens that expire 12 hours after sign-in. ID and
  access tokens still last 1 hour, and the console still renews them in the
  background until the refresh token expires.
  ([#167](https://github.com/awslabs/media-resource-manager/pull/167))

### Fixed

- `cdk synth` and `cdk diff` without an AWS account (no credentials and no
  `CDK_DEFAULT_ACCOUNT`) stop with "The AWS account is unknown, so the
  Cognito domain prefix cannot be built. Set AWS credentials, or set
  CDK_DEFAULT_ACCOUNT to synthesize without credentials." Before, they
  failed with a `domainPrefix` validation error from the Cognito domain.
  With an account, the domain prefix and the synthesized templates are
  unchanged.
  ([#162](https://github.com/awslabs/media-resource-manager/pull/162),
  [#156](https://github.com/awslabs/media-resource-manager/issues/156))
- `delete-stacks.sh` deletes the network interfaces that the DCV cleanup
  Lambda functions leave on the security groups of
  `<acronym>-Dcv-Infrastructure` before it deletes that stack, so the stack
  doesn't end `DELETE_FAILED` because its workstation security group is
  still in use. It deletes only interfaces with status `available` whose
  description starts with `AWS Lambda VPC ENI-<acronym>-`, and prints each
  ID. It waits up to 10 minutes for such interfaces that are still in use
  to be released, then deletes the stack.
  ([#158](https://github.com/awslabs/media-resource-manager/pull/158))
- When a session ends while the **Users** page or the **Dashboard** is
  loading, the browser console doesn't log `SyntaxError: Unexpected end of
  input`. The Users page loads users and groups only when there is a token,
  and both pages read the response body only for a successful response. For
  a failed response other than 401, they log the HTTP status and keep the
  current list; the Users page also shows "Failed to fetch users".
  ([#159](https://github.com/awslabs/media-resource-manager/pull/159),
  [#157](https://github.com/awslabs/media-resource-manager/issues/157))

## [1.6.1] - 2026-11-26

Fixes for regional hub and storage deletes, hostname numbering, the
existing-VPC analyzer and the deploy and cleanup scripts. Console sessions
with Cognito or AD sign-in renew past the 1-hour token lifetime. The pipeline
template and the regional hub code are the same as in 1.6.0, so the upgrade
is a rebuild.

### Upgrade steps

- **Pipeline template changed: no.** Take the
  [quick path](docs/UPGRADING.md#quick-path): set `GitBranch` to the new tag,
  or start a build when `GitBranch` is `main`.
- Regional hubs don't need an **Update**. The regional hub code fingerprint
  (`lib/regional-hub-version.ts`) is the same as in 1.6.0, so **Regions**
  doesn't offer one after the deploy.
- The deploy doesn't replace the DCV Connection Gateways, so DCV sessions
  stay connected.
- Console tabs signed in before the upgrade end their session at the 1-hour
  token expiry and show the sign-in page. Sessions started after the upgrade
  renew as described under **Fixed**.
- Optional, for installations that ran v1.4.3 or earlier: the log group
  `/aws/lambda/<acronym>-create-admin-groups` in the primary Region may still
  hold admin email addresses from earlier deploys. You can delete it or set a
  short retention on it. See
  [Installations that ran v1.4.3 or earlier](docs/UPGRADING.md#installations-that-ran-v143-or-earlier-old-adminsetup-log-group).
  ([#148](https://github.com/awslabs/media-resource-manager/pull/148),
  [#82](https://github.com/awslabs/media-resource-manager/issues/82))

### Fixed

- Deleting a regional hub is refused while workstations remain in its
  Region. The API returns 409 with the count, for example "Terminate the 2
  workstations in us-west-2 before deleting its regional hub.", and lists
  the workstations by hostname and instance ID (up to 20, then "and N
  more"). The hub stays as it is, and no workstation is deleted. Records of
  terminated workstations and failed creates don't count. The delete dialog
  on **Regions** shows each Region's workstation count, lists the
  workstations after a refused delete, and says to snapshot or copy any data
  you need from them, then terminate them before deleting the hub. Before,
  the delete started, and the hub stack's VPC, subnets and security group
  couldn't be removed while those workstations still used them.
  ([#147](https://github.com/awslabs/media-resource-manager/pull/147),
  [#145](https://github.com/awslabs/media-resource-manager/issues/145))
- A workstation launch that fails for lack of capacity doesn't use up a
  hostname number. Windows and Linux creates keep the number they reserved
  when they retry in the next subnet, and give it back to the counter when
  the last subnet fails or the launch fails with another error. macOS
  creates try every subnet with one number and give it back when no
  instance launches. A number goes back only while it's still the newest
  one; if another workstation has taken a later number in the meantime, the
  number stays unused. Before, each failed attempt used up a number, so
  hostnames skipped numbers.
  ([#151](https://github.com/awslabs/media-resource-manager/pull/151),
  [#5](https://github.com/awslabs/media-resource-manager/issues/5))
- Deleting a storage resource whose record has no MRM storage stack works.
  When `cloudFormationStackName` is empty or doesn't start with
  `<Acronym>-Storage-` (for example `N/A` on a record for a file system MRM
  didn't create), MRM removes the record and the DataSync tasks and
  locations it created for that storage, and leaves the file system as it
  is. **Storage** says that only the MRM record was removed. Before, the
  delete returned HTTP 500 and the record stayed. MRM now checks a storage
  stack before it removes the DataSync tasks and locations, so a delete that
  fails or is refused leaves them in place. **Storage** shows the error when
  a delete fails.
  ([#149](https://github.com/awslabs/media-resource-manager/pull/149),
  [#143](https://github.com/awslabs/media-resource-manager/issues/143))
- Deleting FSx for Windows File Server storage or an FSx for ONTAP volume
  that MRM created, from **Storage**, says that a final backup will be kept
  until it's deleted. The delete dialog mentions it, and after the delete the
  API response and the
  **Storage** page give the file system or volume ID, its Region and the
  commands to find and delete the backup. See
  [Deleting Storage](docs/USER_GUIDE.md#deleting-storage).
  ([#152](https://github.com/awslabs/media-resource-manager/pull/152),
  [#118](https://github.com/awslabs/media-resource-manager/issues/118))
- On Windows, `scripts/analyze-vpc.ps1` checks `PrivateSubnetIds`,
  `PublicSubnetIds` and `AvailabilityZones` when `PrivateSubnetIds` is set in
  `parameters.json`, and keeps them, as `scripts/analyze-vpc.sh` does: each
  subnet must be in the VPC, one per AZ, in the order of `AvailabilityZones`.
  It stops without changing `parameters.json` when the subnets differ from
  the ones the install is deployed on, or are in a different order, since
  that would replace the Managed AD directory.
  ([#150](https://github.com/awslabs/media-resource-manager/pull/150),
  [#144](https://github.com/awslabs/media-resource-manager/issues/144))
- The existing-VPC analyzer (`scripts/analyze-vpc.sh` and
  `scripts/analyze-vpc.ps1`) counts a subnet whose default route goes to an
  internet gateway as public, even when it doesn't assign public IPs, so it
  isn't offered or picked as a private subnet.
  ([#117](https://github.com/awslabs/media-resource-manager/pull/117))
- When `deploy.sh` or `deploy.ps1` can't read the Lambda concurrent
  executions quota (for example without credentials, a Region or
  `servicequotas:GetServiceQuota` permission), or the result isn't a number,
  it says "Could not check Lambda concurrency quota (non-blocking)" and goes
  on. `deploy.sh` requests a quota increase only after it has read a quota
  below 2000. Before, a failed read counted as a quota of 0, and `deploy.sh`
  then requested an increase.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155))
- `deploy.sh` and `deploy.ps1` stop with an error when `npm install` fails
  for the LDAP layer (`layers/ldap/nodejs`), or `npm install --omit=dev`
  fails for a folder under `lambda/` (the error names the function), as they
  do for the CDK and frontend installs. Before, `deploy.ps1` carried on, and
  `deploy.sh` stopped without a message of its own.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155))
- When the existing-VPC analyzer fails, `deploy.sh` prints "VPC analysis
  failed (see above)" with the hint to set `PrivateSubnetIds` and
  `PublicSubnetIds`, then exits with code 1. Before, it exited at the
  analyzer without that message.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155))
- When `cdk diff` fails, `deploy.sh` and `deploy.ps1` show its error output,
  repeat its last 20 lines and warn that the deployment may fail for the same
  reason. Before, they hid the error and said a failed diff was normal on a
  first deploy with an imported VPC.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155),
  [#156](https://github.com/awslabs/media-resource-manager/issues/156))
- `deploy.sh` and `deploy.ps1` don't compare the CDK CLI and `aws-cdk-lib`
  minor versions before `npm install`. The CDK CLI has its own version line
  (2.1000.0 and later), so that check couldn't catch an older CLI. The
  scripts run the CDK CLI that `package.json` pins in `devDependencies`
  (`aws-cdk`), which `npm install` installs.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155))
- `delete-stacks.sh` shows the error when a `delete-stack` call fails. When
  a stack's status stays outside `DELETE_*` (for example `UPDATE_COMPLETE`
  because another stack still imports its exports), it gives up on that
  stack after 3 retries, says why and names any earlier stack that ended
  `DELETE_FAILED`, then goes on to the next stack. When a stack ends
  `DELETE_FAILED`, it says that later stacks may be blocked by it. When any
  stack wasn't deleted, the script ends with a list of those stacks and
  exits with code 1, so a caller can tell the teardown is incomplete.
  Before, it retried such a stack every 30 seconds without end, and exited
  with code 0 even when stacks were left.
  ([#155](https://github.com/awslabs/media-resource-manager/pull/155))
- With Cognito sign-in, the console keeps an active user signed in past the
  1-hour ID token lifetime. It keeps the Cognito refresh token in the tab's
  `sessionStorage`, next to the ID token, and gets a new ID token 5 minutes
  before the current one expires, when a page loads with an expired one, and
  when the API answers 401. Calls made during a refresh wait for it and are
  sent with the new token. When Cognito refuses the refresh token (expired
  or revoked), the console clears the session and shows the sign-in page.
  **Sign out** clears all three values and revokes the refresh token. A new
  tab or window still needs its own sign-in. The refresh time comes from the
  token's lifetime, counted from when the tab received it (5 minutes before
  the end, or halfway for tokens that last 10 minutes or less), so a computer
  clock that is wrong doesn't change it, and at most one background refresh
  starts per minute. AD sessions use the same timing.
  ([#153](https://github.com/awslabs/media-resource-manager/pull/153),
  [#85](https://github.com/awslabs/media-resource-manager/issues/85))
- With AD sign-in (`useCognitoAuth=false`), the console renews the 1-hour
  session token through the new `POST /auth/ldap/refresh` route, about 5
  minutes before it expires, for up to 12 hours after sign-in. The route is
  behind the API's JWT authorizer. The `ldap-auth` Lambda verifies the
  current token again (only the `HS256` header MRM issues, the signature and
  the expiry), reads the user's AD record with the AD service account, and
  refuses a deleted, disabled or expired account. The new token carries the
  admin status from the user's current AD groups. The 12-hour cap is counted
  from a new `auth_time` claim set at sign-in; it is fixed, not a setting.
  Tokens issued before this version have no `auth_time` and can't be
  renewed, so those sessions end at their 1-hour expiry, as before. No
  password or other secret is stored in the browser. The JWT authorizer now
  accepts only that same `HS256` header for AD tokens, and neither Lambda
  logs sign-in names.
  ([#154](https://github.com/awslabs/media-resource-manager/pull/154),
  [#85](https://github.com/awslabs/media-resource-manager/issues/85))

### Security

- The AD sign-in Lambda (`ldap-auth`) logs sign-in requests, LDAP binds and
  user record updates without the sign-in name.
  ([#146](https://github.com/awslabs/media-resource-manager/pull/146))

## [1.6.0] - 2026-11-25

Fixes for SMB storage on Windows workstations, the `ResourceAdmin` password
with AWS Managed Microsoft AD, the DCV Connection Gateway install, console
sessions and **Connect** in regional hubs, the existing-VPC analyzer and the
stack cleanup scripts. The pipeline template changed. This release updates
regional hubs and replaces the DCV Connection Gateways in the primary Region
and in each hub, so DCV sessions disconnect once and users reconnect from the
console. Plan the upgrade outside working hours.

### Upgrade steps

- The pipeline template changed: the `AdMode` parameter defaults to empty
  ([#125](https://github.com/awslabs/media-resource-manager/pull/125)).
  Update the pipeline stack with `scripts/deploy-pipeline.yaml` from the
  release tag before you start the build. Follow the full path in
  [Upgrading](docs/UPGRADING.md), not the quick path.
- After the deploy finishes, open **Regions** in the MRM console and click
  **Update** on each regional hub. The hub update brings in the Windows
  auto-login change
  ([#119](https://github.com/awslabs/media-resource-manager/pull/119)),
  the hub console session check and **Connect** retry
  ([#120](https://github.com/awslabs/media-resource-manager/pull/120))
  and the gateway install checks
  ([#136](https://github.com/awslabs/media-resource-manager/pull/136)).
  It replaces the hub's DCV Connection Gateway, which disconnects DCV
  sessions on that gateway.
- The deploy replaces the primary Region's DCV Connection Gateways one at a
  time (the gateway install change in
  [#136](https://github.com/awslabs/media-resource-manager/pull/136)). DCV
  sessions on a gateway that is being replaced disconnect, and users
  reconnect from the console. Plan the deploy and the hub updates outside
  working hours.
- No action needed for the `ResourceAdmin` password fix below. With
  `AdMode=managed`, the first deploy of this version sets the `ResourceAdmin`
  password to the value stored in its Secrets Manager secret. The value does
  not change, so nothing that uses the secret needs updating.
- With AD sign-in (`useCognitoAuth=false`), domain-joined Windows workstations
  mount FSx for Windows storage with the signed-in user's AD identity. Before
  you upgrade, check that the users, or an AD group they belong to, have share
  and NTFS permissions on each FSx for Windows file share. See
  [#130](https://github.com/awslabs/media-resource-manager/issues/130) for
  how to grant them.
- With an existing VPC, check before you upgrade that each subnet in
  `PrivateSubnetIds` has a `0.0.0.0/0` route to a NAT gateway, NAT instance,
  transit gateway, firewall endpoint or Cloud WAN core network (see the VPC
  analyzer fix below,
  [#135](https://github.com/awslabs/media-resource-manager/pull/135)). An
  install whose subnets are already saved in `PrivateSubnetIds` and
  `PrivateRouteTableIds` gets a warning in the build log for a subnet without
  that route, and the upgrade continues. The check stops the deployment when
  the analyzer picks or validates the subnets: on a first deploy, when
  `PrivateSubnetIds` changes, and on every deploy of an install that has no
  `PrivateRouteTableIds` saved (its private subnets use the VPC main route
  table) or no `PrivateSubnetIds` and one private subnet per AZ. Add the
  missing route to fix either case; changing `PrivateSubnetIds` on a
  deployed install replaces the Managed AD directory.

### Added

- [Upgrading](docs/UPGRADING.md), a step-by-step guide to upgrading an
  installation to a new release: the pipeline template from the release tag,
  a change set preview, the build, regional hub updates, checks and rollback.
  The README's upgrade notes moved there, and the user guide now says when a
  regional hub **Update** replaces the hub's DCV Connection Gateway.
  ([#126](https://github.com/awslabs/media-resource-manager/pull/126))

### Changed

- `scripts/create-multipart-upload.py` takes the target bucket, object key
  and file size as required arguments, and the part size as an option
  (default 500 MB):
  `python3 scripts/create-multipart-upload.py <bucket> <key> <file_size_bytes> [--part-size MB]`.
  ([#134](https://github.com/awslabs/media-resource-manager/pull/134))

### Fixed

- Windows workstation records store the **Join Domain** setting
  (`joinDomain`). The FSx SMB mount manager and the workstation start
  workflow use it to choose integrated authentication and the domain-joined
  start path. For records created by earlier versions, the mount manager
  reads the instance's computer name from SSM and stores the answer;
  otherwise both use the console's Join Domain default for the deployment's
  sign-in mode.
  ([#123](https://github.com/awslabs/media-resource-manager/pull/123))
- With `AdMode=managed`, MRM keeps the `ResourceAdmin` password from
  expiring. AWS Managed Microsoft AD expires passwords after the directory's
  maximum password age (42 days by default), and an expired `ResourceAdmin`
  password stopped FSx for Windows File Server storage creation,
  `ResourceAdmin` sign-in, SMB mounts and DataSync SMB locations. MRM now sets
  the password to its stored value on the first deploy of this version and
  every 30 days after that, through the AWS Directory Service API. A failed
  scheduled reset raises the
  `<Acronym>-ResourceAdmin-Password-Refresh-Failed` CloudWatch alarm, and a
  failed reset during deployment fails the deployment.
  ([#129](https://github.com/awslabs/media-resource-manager/pull/129),
  [#128](https://github.com/awslabs/media-resource-manager/issues/128))
- On standalone Windows workstations, attaching storage a few seconds after
  detaching it mounts the drive. The mount manager waits until the
  workstation's previous SMB mount secret is fully removed before it writes
  the new one, and if it can't write the secret it reports an error instead
  of sending a logon script without credentials. On Windows workstations, a
  mount requested while the previous one is still running now runs after it
  instead of being skipped, so attaching and then detaching quickly ends
  with the drive removed, and a Run Command that can't start the mount
  reports a failure. If storage is attached or detached again while the
  mount manager is still preparing a workstation's script, it starts over
  from the current setting instead of sending the older script. The mount
  log on the workstation (`C:\Windows\Temp\fsx-mount-log.txt`) shows the
  time of each step and how long the credential read took, and says
  "completed with errors" when a mount failed. The logon script reads its
  credentials with a signed Secrets Manager request using the workstation's
  instance role, which takes under a second instead of the minute or more it
  took to load AWS Tools for PowerShell, and runs at normal priority. The
  workstation needs a route to Secrets Manager in its own Region (a NAT
  gateway or a Secrets Manager interface endpoint with private DNS), as the
  existing credential reads do.
  ([#131](https://github.com/awslabs/media-resource-manager/pull/131))
- The web console loads the new release on the next page load after an
  upgrade, without a hard refresh. `index.html` and `config.json` are served
  with `Cache-Control: no-cache`, and the hashed bundles under `assets/` with
  a one-year immutable `Cache-Control`.
  ([#124](https://github.com/awslabs/media-resource-manager/pull/124))
- `delete-stacks.sh` with an acronym argument (`./delete-stacks.sh MRM`)
  cleans up only the product's own SSM parameters. It takes the product name
  from `cdk.json`, or the default name, whether or not you pass an acronym,
  and refuses the SSM step if the parameter path would be `/`. Before, passing
  an acronym left the product name empty, and the SSM step listed and deleted
  every parameter in the Region.
  ([#133](https://github.com/awslabs/media-resource-manager/pull/133))
- `delete-stacks.sh` stops on AWS CLI errors. It checks your credentials
  before it starts, counts a stack as deleted only when CloudFormation says
  it does not exist, and stops with the error when a list call in the cleanup
  steps fails. Before, an error such as expired credentials made it report
  live stacks as already deleted and the cleanup steps as finding nothing. If
  your credentials expire during a run, refresh them and run the script again.
  ([#133](https://github.com/awslabs/media-resource-manager/pull/133))
- A DCV Connection Gateway that can't download or install its package is
  replaced instead of staying in service. The install script stops with an
  `ERROR` line in `/var/log/dcv-connection-gateway-install.log` when a
  download fails, times out or is empty, when the package install fails, or
  when the `dcv-connection-gateway` service isn't installed. Downloads retry
  and time out instead of hanging. The gateway Auto Scaling groups in the
  primary Region and in regional hubs use ELB health checks with a
  15-minute grace period, so a gateway that fails its load balancer health
  checks is replaced. A gateway that can never install (for example, with no
  outbound internet access) is replaced again after each grace period until
  the cause is fixed. The script no longer downloads the unused DCV server
  bundle, and the unused `scripts/connection-gwy-user-data.sh` is removed.
  Regional hubs get the change when you **Update** them, which replaces the
  hub's gateway.
  ([#136](https://github.com/awslabs/media-resource-manager/pull/136))
- Deleting the DCV infrastructure stack succeeds when a workstation record
  points to an instance that is already terminated or no longer exists. The
  stack's cleanup step terminates only the workstation instances that still
  exist and aren't already shutting down or terminated, and counts the rest
  as cleaned up. Other EC2 errors, such as a denied request, still fail the
  delete. Before, EC2's `InvalidInstanceID.NotFound` error for an instance
  that was already gone failed the cleanup step and left the stack in
  `DELETE_FAILED`.
  ([#137](https://github.com/awslabs/media-resource-manager/pull/137))
- With an existing VPC (`VpcId`), the VPC analyzer checks that each private
  subnet has outbound internet access. `scripts/analyze-vpc.sh` (and
  `scripts/analyze-vpc.ps1`) looks at the subnet's route table, or the VPC
  main route table when the subnet has none of its own, for a `0.0.0.0/0`
  route that is not a blackhole to a NAT gateway, transit gateway, NAT
  instance, network interface, VPC endpoint (AWS Network Firewall or Gateway
  Load Balancer) or Cloud WAN core network. An internet gateway, VPC peering
  or no default route fails the check. The DCV Connection Gateway and
  workstations can launch in any private subnet, and an instance in a subnet
  without that route could not download its software and never became
  ready. The check runs in two modes:
  - When the analyzer picks or validates the subnets (given in
    `PrivateSubnetIds`, one per AZ, or chosen at the prompt), a failed check
    stops the deployment and leaves `parameters.json` unchanged.
  - When the subnets are already saved and `deploy.sh` (or `deploy.ps1`)
    skips the analyzer, it runs only this check
    (`scripts/analyze-vpc.sh --check-egress`), prints a warning and continues.

  Both name the subnet, its AZ, the route table and the route that is
  needed. A default route the analyzer cannot verify, such as a virtual
  private gateway, gets a warning.
  ([#135](https://github.com/awslabs/media-resource-manager/pull/135))
- On Windows, `scripts/analyze-vpc.ps1` analyzes an existing VPC's subnets
  and NACLs. Its subnet and NACL checks read the VPC data they are given
  (they failed with `SyntaxError: ... is not valid JSON`), and the analyzer
  stops `deploy.ps1` with an error when a step fails instead of exiting 0.
  ([#135](https://github.com/awslabs/media-resource-manager/pull/135))

- In regional hubs, a new workstation shows **Ready** only after its DCV
  console session is READY. The check makes its Session Manager calls
  through the hub's `dcv-session-manager`, which accepts them only from a
  direct invoke and only for the describe calls and one `CONSOLE` session on
  that instance. Until a hub is updated, its workstations are created as
  before. **Connect** returns within API Gateway's 29-second limit: when a
  new console session isn't ready after 15 seconds, the API returns 409
  `session-starting`, and the browser viewer and the native client
  **Connect** buttons retry up to 4 times with "Starting your session". The
  hub DCV Lambda role can read AMIs in the hub Region
  (`ec2:DescribeImages`). Needs a hub **Update**.
  ([#120](https://github.com/awslabs/media-resource-manager/pull/120),
  [#114](https://github.com/awslabs/media-resource-manager/issues/114))
- The pipeline template's `AdMode` parameter defaults to empty, which keeps
  the mode in the stored deployment config, like the other optional pipeline
  parameters. A new install still gets `managed`. A pipeline stack that set
  `connector` through `MRM_PARAM_OVERRIDES` keeps it when the stack is
  updated with the new template. If your pipeline stack already has
  `AdMode=managed` set and the deployment runs in connector mode, set
  `AdMode` to `connector` or leave it empty when you update the stack.
  ([#125](https://github.com/awslabs/media-resource-manager/pull/125))
### Removed

- The unused `GET /auth/validate` route and its `validate-jwt` Lambda.
  Protected routes validate tokens with the API's JWT authorizer.
  ([#121](https://github.com/awslabs/media-resource-manager/pull/121))

### Security

- `POST /auth/ldap` validates the sign-in request (a JSON body with a string
  username and password, bounded lengths, and only characters allowed in an
  AD account name) and returns the existing generic 400 otherwise. The API
  stage throttles the route at 10 requests per second with a burst of 20.
  ([#121](https://github.com/awslabs/media-resource-manager/pull/121))
- Windows SMB mounts that need a credential (FSx for Windows on standalone
  workstations, FSx for ONTAP with an SMB user) read it at logon from a
  secret for that workstation,
  `/<ProductName>/Workstation/<instanceId>/SmbMount`. The Run Command and the logon script carry the secret's ARN, and the
  script maps each drive with `New-PSDrive -Persist` and a PSCredential. The
  secret's resource policy allows reads only from that instance's role
  session, FSx for ONTAP mounts get only the SMB user, and the secret is
  deleted when none of the workstation's mounts needs a credential and when
  the workstation is deleted. Each such
  workstation has one secret (Secrets Manager list price USD 0.40 per secret
  per month). Running workstations get the new logon script the next time
  the mount manager runs for them, for example when their storage settings
  are saved.
  ([#122](https://github.com/awslabs/media-resource-manager/pull/122))
- On standalone Windows workstations, auto-login sets the Administrator
  password in the PowerShell process with `Set-LocalUser` and a SecureString,
  as macOS auto-login does. It sets the account password before it writes
  `DefaultPassword` to the Winlogon key, and stops with an error when the
  secret is empty or the password can't be set. Hub workstations get the
  change with a hub **Update**.
  ([#119](https://github.com/awslabs/media-resource-manager/pull/119))

## [1.5.0] - 2026-11-23

Browser sessions open in a viewer page in the MRM console and reach a
token-only DCV Connection Gateway through CloudFront. The native DCV client
gets a TCP option, regional hubs get scoped IAM, and Linux workstation setup
and the deployment pipeline get several fixes. Regional hubs need an update.

### Upgrade steps

- Don't create, update or delete a regional hub while the deploy runs. The
  deploy changes the policies of the hub CloudFormation role, and a hub
  operation in progress at that moment can fail with `AccessDenied`.
- If you deploy through the CodeBuild pipeline, update the pipeline stack
  (for example `MRM-DeployPipeline`) with the new
  `scripts/deploy-pipeline.yaml` first, then start a build yourself with
  `aws codebuild start-build --project-name <project-name>`. A stack update
  may not start a build, and the new build steps run only in a build started
  after the update.
- After the deploy finishes, open **Regions** in the MRM console and click
  **Update** on each regional hub. The banner lists the hubs that need it.
  The hub update brings in the scoped hub IAM roles
  ([#99](https://github.com/awslabs/media-resource-manager/pull/99)), the new
  gateway browser path
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103)) and the
  hub session manager fix
  ([#115](https://github.com/awslabs/media-resource-manager/pull/115)).
- Connection gateways are replaced one at a time: the primary Region's
  gateways during the deploy, and each hub's gateway during its **Update**.
  DCV sessions on a gateway that is being replaced disconnect, and users
  reconnect from the console. Plan the deploy and the hub updates outside
  working hours.
- If your account uses VPC Block Public Access, read
  [Deploying in accounts with VPC Block Public Access](README.md#deploying-in-accounts-with-vpc-block-public-access)
  before you deploy.
- With `DcvBrowserPath=cloudfront` (the default), a new install or a hub
  **Update** takes about 15 minutes longer while the CloudFront distribution
  deploys, and each gateway Region adds an Application Load Balancer (about
  USD 16 per month plus LCUs in us-east-1). Set `DcvBrowserPath=direct` to
  connect browsers to the gateway directly instead.

### Added

- Browser sessions open in a viewer page served by the MRM console:
  **Connect → Browser** opens `/connect/<instanceId>` in a new tab, signed in
  with the console session. The page uses the Amazon DCV Web UI SDK and
  connects with the DCV session token only. `deploy.sh` fetches the pinned
  Amazon DCV Web Client SDK at build time and checks its GPG signature and
  SHA-256; `deploy.ps1` runs the same step through `bash` (Git Bash or WSL).
  ([#104](https://github.com/awslabs/media-resource-manager/pull/104))
- New setting `DcvBrowserPath`: `cloudfront` (default) or `direct`. With
  `cloudfront`, each gateway Region gets a CloudFront distribution with a VPC
  origin and an internal Application Load Balancer in front of the gateway.
  See [Gateway browser path](docs/GATEWAY_BROWSER_PATH.md).
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- New optional setting `DcvHostedZoneId`: a DNS-validated ACM certificate on
  the load balancer, so CloudFront connects to it over HTTPS.
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- New optional settings `DcvAllowedClientCidrs` and `DcvAllowedPrefixListIds`
  limit the gateway's TCP 8443 and UDP 8444 to those sources, in the primary
  Region and in hubs.
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- The pipeline template (`scripts/deploy-pipeline.yaml`) has the parameters
  `DcvBrowserPath`, `DcvHostedZoneId`, `DcvAllowedClientCidrs` and
  `DcvAllowedPrefixListIds`. Empty keeps the stored value.
  ([#111](https://github.com/awslabs/media-resource-manager/pull/111))
- **Settings → Session Management → Native client protocol**: **QUIC (UDP)**,
  the default, or **TCP (WebSocket)** for networks that block UDP.
  ([#104](https://github.com/awslabs/media-resource-manager/pull/104),
  [#47](https://github.com/awslabs/media-resource-manager/issues/47))
- New pipeline parameters `PrivateSubnetIds` and `PublicSubnetIds` (default
  empty) choose the subnets in an imported VPC that has more than one private
  subnet per Availability Zone. The analyzer validates the choice and stops
  the build with a clear message when it's missing or invalid.
  ([#89](https://github.com/awslabs/media-resource-manager/pull/89),
  [#18](https://github.com/awslabs/media-resource-manager/issues/18))

### Changed

- The DCV Connection Gateway accepts DCV session-token connections only and
  serves no web client page. Browser sessions use the console viewer; native
  clients connect as before.
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- The gateway Auto Scaling group has a rolling update policy, so a launch
  template change replaces running gateways one at a time.
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- Gateway and Session Manager security groups: the health check and Session
  Manager ports accept only the VPC's IPv4 CIDR blocks, including secondary
  blocks, and the unused gateway UDP 8443 rule is removed. The primary Region
  keeps the VPC's blocks in a `<ProductName>-VpcCidrs` prefix list.
  ([#103](https://github.com/awslabs/media-resource-manager/pull/103))
- The session API returns `browserGatewayUrl`, the address the browser viewer
  connects to. Hubs created before this release use the gateway's own address
  until their next **Update**.
  ([#104](https://github.com/awslabs/media-resource-manager/pull/104))
- The `<ACRONYM>-Api` stack creates one Lambda invoke permission per function,
  which brings it from 497 to 356 of CloudFormation's 500 resources per stack.
  ([#92](https://github.com/awslabs/media-resource-manager/pull/92),
  [#59](https://github.com/awslabs/media-resource-manager/issues/59))
- Lambdas load `authz.js` from `lambda/shared/` instead of per-Lambda copies.
  ([#93](https://github.com/awslabs/media-resource-manager/pull/93),
  [#58](https://github.com/awslabs/media-resource-manager/issues/58))
- cdk-nag runs only with `-c nag=true` (`npm run nag`), and
  `scripts/generate-nag-report.sh` reads the current CDK CLI output.
  ([#88](https://github.com/awslabs/media-resource-manager/pull/88),
  [#61](https://github.com/awslabs/media-resource-manager/issues/61))
- The frontend dev server binds to `127.0.0.1`.
  ([#104](https://github.com/awslabs/media-resource-manager/pull/104))

### Fixed

- Linux workstations: phase 1 installs AWS CLI v2 when the image has none,
  after checking the installer's PGP signature, and setup fails when the
  default user's password can't be set.
  ([#86](https://github.com/awslabs/media-resource-manager/pull/86),
  [#78](https://github.com/awslabs/media-resource-manager/issues/78))
- Linux workstations show **Ready** only after a DCV console session reaches
  READY, so the first **Connect** finds a working desktop.
  ([#97](https://github.com/awslabs/media-resource-manager/pull/97),
  [#95](https://github.com/awslabs/media-resource-manager/issues/95))
- Ubuntu GPU workstations install `linux-modules-extra` for the running
  kernel, so `nvidia_drm` loads and the desktop starts.
  ([#96](https://github.com/awslabs/media-resource-manager/pull/96),
  [#94](https://github.com/awslabs/media-resource-manager/issues/94))
- Linux workstations without a GPU serve the console session from Xdcv, so
  the session can be resized past 800x600.
  ([#101](https://github.com/awslabs/media-resource-manager/pull/101),
  [#100](https://github.com/awslabs/media-resource-manager/issues/100))
- The README's pipeline deploy commands include `--s3-bucket`, which
  CloudFormation requires for templates over 51,200 bytes.
  ([#91](https://github.com/awslabs/media-resource-manager/pull/91),
  [#90](https://github.com/awslabs/media-resource-manager/issues/90))
- The CodeBuild pipeline keeps the deployment config in SSM: it stores
  `parameters.json` as compact JSON, checks that it fits the 8,192-byte
  parameter limit, and fails the build when saving the config or `cdk.json`
  fails. Values set with `MRM_PARAM_OVERRIDES` or in the SSM parameter are
  kept by later builds. The README says that creating the pipeline stack
  starts the first build.
  ([#111](https://github.com/awslabs/media-resource-manager/pull/111))
- Creating a workstation in a regional hub whose IAM role names have a Region
  suffix works. The instance-create Lambdas can pass the hub workstation
  role in each naming form, only to EC2. Hubs need no update for this fix.
  ([#113](https://github.com/awslabs/media-resource-manager/pull/113))
- In regional hubs, the session manager reads the workstation tables in the
  primary Region. Linux and macOS hub workstations get the right default
  session owner, and assigned users can connect to hub workstations. Needs a
  hub **Update**.
  ([#115](https://github.com/awslabs/media-resource-manager/pull/115))
- `npm run build` compiles the tests again after a `StorageStack` prop was
  removed.
  ([#110](https://github.com/awslabs/media-resource-manager/pull/110))

### Security

- Lambda logs record only method, resource and request ID for API requests.
  The sign-in trigger, the storage CloudFormation worker and the workstation
  list Lambdas log summary fields such as the trigger source, group counts and
  stack name.
  ([#87](https://github.com/awslabs/media-resource-manager/pull/87))
- FSx for Windows self-managed AD credentials are read through CloudFormation
  dynamic references. The template generator handles only the secret's name
  or ARN.
  ([#98](https://github.com/awslabs/media-resource-manager/pull/98))
- The regional hub CloudFormation role uses scoped policies, and every IAM
  role in a hub carries the `<ProductName>-RegionalHub-Boundary` permissions
  boundary. The same hub update includes code-scanning fixes in the hub's
  `configure-ontap-cifs` Lambda.
  ([#99](https://github.com/awslabs/media-resource-manager/pull/99),
  [#62](https://github.com/awslabs/media-resource-manager/issues/62))
- The external developer policy in `scripts/codecommit-repo-setup.yaml`
  applies its protected-branch deny to `main` and to `deploy/*` separately,
  following the AWS CodeCommit branch-protection example. Pushes, merges,
  branch deletes and file writes on those branches are denied; git pushes to
  other branches are allowed.
  ([#112](https://github.com/awslabs/media-resource-manager/pull/112))

## [1.4.4] - 2026-11-22

First-use fixes for admin invites, the first Windows connect, and the DCV
client prompt.

### Added

- When **Connect via client** doesn't open the Amazon DCV client, the console
  shows a dialog with a download link, **Try again**, and **Connect in
  browser** when browser sessions are on.
  ([#80](https://github.com/awslabs/media-resource-manager/pull/80),
  [#69](https://github.com/awslabs/media-resource-manager/issues/69))
- The deploy warns when `AdminEmails` is empty, and the Frontend stack has an
  `AdminOnboardingCommands` output with the commands to add the first admin.
  ([#83](https://github.com/awslabs/media-resource-manager/pull/83),
  [#20](https://github.com/awslabs/media-resource-manager/issues/20))

### Changed

- Windows workstations can take a minute or two longer to reach **Ready**,
  while the console session starts.
- The upgrade attaches the user pool's Lambda triggers again if a manual
  `aws cognito-idp update-user-pool` call removed them.

### Fixed

- Admin invite emails link to the web console, or to your custom frontend URL.
  Admin accounts are created after the frontend URL is known.
  ([#83](https://github.com/awslabs/media-resource-manager/pull/83),
  [#8](https://github.com/awslabs/media-resource-manager/issues/8))
- The first **Connect** to a new Windows workstation in the primary Region
  works: creation waits for a ready DCV console session after the post-setup
  reboot.
  ([#81](https://github.com/awslabs/media-resource-manager/pull/81),
  [#6](https://github.com/awslabs/media-resource-manager/issues/6))

## [1.4.3] - 2026-11-22

### Added

- `docs/DEVELOPMENT.md`: a contributor guide for building, testing, the
  architecture rules and regional hubs
  ([#71](https://github.com/awslabs/media-resource-manager/pull/71)), and the
  versioning and release policy
  ([#76](https://github.com/awslabs/media-resource-manager/pull/76)).
- `docs/FSXN_IMPLEMENTATION_GUIDE.md` names the ONTAP credentials secret and
  its keys. ([#79](https://github.com/awslabs/media-resource-manager/pull/79))

### Changed

- Scanner configurations are trimmed to current entries, and
  `docs/SECURITY_SCANNING.md` documents the suppressions.
  ([#74](https://github.com/awslabs/media-resource-manager/pull/74))

### Fixed

- The regional hub fingerprint test is stable when two files share a cached
  timestamp. ([#72](https://github.com/awslabs/media-resource-manager/pull/72))

### Security

- Each new FSx for NetApp ONTAP file system's storage stack generates its admin
  secret with Secrets Manager, and CloudFormation passes it to FSx through a
  dynamic reference. The `OntapAdminCredentials` secret keeps the same four
  keys. Existing file systems keep their credentials.
  ([#77](https://github.com/awslabs/media-resource-manager/pull/77))
- ONTAP passwords come from a cryptographically secure random source.
  ([#73](https://github.com/awslabs/media-resource-manager/pull/73))

## [1.4.2] - 2026-11-21

### Upgrade steps

- Click **Update** on each regional hub once more. The way hub versions are
  calculated changed, so each hub shows as needing an update one last time.

### Changed

- The CDK upgrade changes the deployed templates: Step Functions state machine
  roles trust Step Functions only for state machines in the same account and
  Region, Network Load Balancer listeners in `<ACRONYM>-Dcv-Infrastructure`
  get the stack's tags, and CDK's frontend deployment handler runs on arm64.
  ([#68](https://github.com/awslabs/media-resource-manager/pull/68))

### Fixed

- Regional hubs show as needing an update only when their code changes. The
  hub version covers source files and lockfiles only.
  ([#68](https://github.com/awslabs/media-resource-manager/pull/68))

### Security

- Dependency updates: `aws-cdk-lib` 2.278 and the `aws-cdk` CLI 2.1149
  (`brace-expansion`, `minimatch`), `@aws-sdk/xml-builder` 3.972.43
  (`fast-xml-parser`), and `vitest` 5.1.1 (`@vitest/mocker`).
  ([#68](https://github.com/awslabs/media-resource-manager/pull/68))

## [1.4.1] - 2026-11-21

### Upgrade steps

- Click **Update** on each regional hub the banner lists. Running workstations
  aren't affected. The update adds a launch template version with the current
  Amazon Linux 2023 AMI for the Session Manager and Connection Gateway,
  without replacing their running instances.
- 365-day log retention deletes events older than 365 days from Lambda log
  groups that had no retention. To use another period, set
  `lambdaLogRetentionDays` in `cdk.json` or `LambdaLogRetentionDays` in
  `parameters.json` (`0` turns it off). In the CodeBuild pipeline, start a
  build with `MRM_PARAM_OVERRIDES` set to `{"LambdaLogRetentionDays":"90"}`,
  with the value written as a string.

### Added

- Each regional hub records which code it runs. The Regions page has an
  **Update** button for each hub, and admins see a banner and a badge while a
  hub needs an update.
- New stack `<ACRONYM>-Log-Retention`, deployed last; `delete-stacks.sh`
  removes it.

### Changed

- IAM: the Log-Retention function can list Lambda functions and their tags,
  create log groups and set log retention. The regional hub list and get
  functions can read hub stack status, and the template generator can read
  hub stack templates.

### Fixed

- Regional hub updates change SSM documents in place and keep the hub's IAM
  role and instance profile names, so the update completes.
- A hub whose update has finished shows **Available**, or **Update failed**
  with the error.

### Security

- Lambda logs replace Cognito tokens, DCV connection tokens and other
  credentials with `[REDACTED]`, and the DCV session manager logs field names
  only. Step Functions task tokens and CloudFormation custom resource response
  URLs are left out of logs.
  ([#63](https://github.com/awslabs/media-resource-manager/pull/63))
- MRM Lambda log groups without a retention period, including those in
  regional hubs, get 365-day retention.
  ([#63](https://github.com/awslabs/media-resource-manager/pull/63))

## [1.4.0] - 2026-11-08

### Upgrade steps

- Check the Software Library. Installers uploaded more than 30 days before the
  upgrade may be gone; entries marked **Installer missing** need **Edit →
  Replace installer** before their pipelines can build.

### Added

- **Change base image** in Edit pipeline, for the pipeline's platform.
- **Replace installer** in Edit Software. A file with the same name replaces
  the installer in place; a different name creates a new component version.
- An **Installer missing** warning in the Software Library, and the failure
  reason of a failed pipeline in a tooltip.
- Base image descriptions give each OS's security support end date.
- Installers over 5 GB are rejected when the file is chosen.

### Changed

- Pipelines on a built-in base image (Windows Server, Ubuntu, Rocky Linux)
  build on the latest AWS AMI for that OS, starting with their next edit or
  build. Custom and golden-image bases stay pinned.
- The check for raw Amazon macOS AMIs as a pipeline base matches by owner
  alias.
- Installer file names with `/`, `\`, quotes, backticks, `$` or control
  characters are rejected, and Create pipeline accepts only a built-in base
  image ID or an AMI ID.
- IAM: the software-library Lambda gets `s3:ListBucket` on the uploads bucket.

### Fixed

- Image pipeline names with characters such as `/` work and are shown as
  entered ([#48](https://github.com/awslabs/media-resource-manager/issues/48)).
- Editing and building a pipeline keep working after AWS retires its original
  base AMI, and a deleted custom AMI shows a message to choose a new base
  ([#49](https://github.com/awslabs/media-resource-manager/issues/49)).
- **Images → Create Workstation** selects the image you clicked
  ([#53](https://github.com/awslabs/media-resource-manager/issues/53)).
- The uploads bucket keeps Software Library installers
  ([#54](https://github.com/awslabs/media-resource-manager/issues/54)).

Earlier releases are listed on the
[GitHub releases page](https://github.com/awslabs/media-resource-manager/releases).

[Unreleased]: https://github.com/awslabs/media-resource-manager/compare/v1.8.0...HEAD
[1.8.0]: https://github.com/awslabs/media-resource-manager/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/awslabs/media-resource-manager/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/awslabs/media-resource-manager/compare/v1.6.2...v1.7.0
[1.6.2]: https://github.com/awslabs/media-resource-manager/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/awslabs/media-resource-manager/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/awslabs/media-resource-manager/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/awslabs/media-resource-manager/compare/v1.4.4...v1.5.0
[1.4.4]: https://github.com/awslabs/media-resource-manager/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/awslabs/media-resource-manager/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/awslabs/media-resource-manager/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/awslabs/media-resource-manager/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/awslabs/media-resource-manager/compare/v1.3.4...v1.4.0
