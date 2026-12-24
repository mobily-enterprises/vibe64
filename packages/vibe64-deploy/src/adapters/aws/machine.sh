# Made by Vibe64: runs one service's image on this machine (the line above names where its spec is), then says it is ready.
set -euo pipefail
dnf install -y -q docker jq
systemctl enable --now docker
token="$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 900' http://169.254.169.254/latest/api/token)"
imds() { curl -fsS -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/$1"; }
read -r spec_uri spec_sha < <(imds user-data | sed -n 's/^# vibe64-spec //p')
region="$(imds meta-data/placement/region)"
spec="$(aws s3 cp "$spec_uri" - --region "$region")"
if [ "$(printf '%s' "$spec" | sha256sum | cut -d ' ' -f 1)" != "$spec_sha" ]; then
  echo "The spec at $spec_uri is not the one this machine's user data names." >&2
  exit 1
fi
field() { jq -r --arg name "$1" '.[$name]' <<<"$spec"; }
# Every field is read into its own variable first, so jq's failure stops the script: read as an argument (the log group,
# the health path, the names job's image), it was an empty value, and the machine went on.
port="$(field port)"
image="$(field image)"
privileged="$(field privileged)"
log_group="$(field logGroup)"
service="$(field service)"
health_path="$(field healthPath)"
names_service="$(field namesService)"
names_image="$(field namesImage)"
group="$(field group)"
V64_INSTANCE_ID="$(imds meta-data/instance-id)"
V64_PRIVATE_ADDRESS="$(imds meta-data/local-ipv4)"
work_dir=/srv/work
# Two lines, so a failed mkdir stops the script: left of an && set -e ignored it.
mkdir -p "$work_dir"
chown 10001:10001 "$work_dir"
# What the container is given, each NAME=value: the instance facts, then the spec's settings and secrets. They reach
# the container alone, through env in front of its docker run, never this script's own shell: exported here, a setting
# named as one of the script's variables (image, port) ran another image or waited on another port, PATH lost jq and
# aws, and the app's own AWS key (AWS_ACCESS_KEY_ID, AWS_PROFILE) signed the machine's calls instead of its role.
given=("V64_INSTANCE_ID=$V64_INSTANCE_ID" "V64_PRIVATE_ADDRESS=$V64_PRIVATE_ADDRESS" "V64_INSTANCE_URL=http://$V64_PRIVATE_ADDRESS:$port"
  "V64_WORK_DIR=$work_dir")
# Each list is read first, so jq's failure stops the script: read as the loop's < <( ), it was an empty list.
setting_names="$(jq -r '.env | keys[]' <<<"$spec")"
# $( ) drops a value's trailing newlines (a PEM key's), which AWS's own services keep: each value is written with no
# newline of jq's (-j), then an x after a read that succeeded keeps its own, and goes.
while IFS= read -r name; do
  [ -n "$name" ] || continue
  value="$(jq -j --arg name "$name" '.env[$name]' <<<"$spec" && printf x)"
  value="${value%x}"
  given+=("$name=$value")
done <<<"$setting_names"
# Each secret: a key of a JSON secret, or (its key empty) the whole of one. Fields are split on \x1f, which bash never
# merges as it merges tabs, so an empty key stays in its place.
secret_lines="$(jq -r '.secrets | to_entries[] | [.key, .value.arn, (.value.key // ""), (.value.versionId // "")] | join("\u001f")' <<<"$spec")"
while IFS=$'\x1f' read -r name arn key version; do
  [ -n "$name" ] || continue
  # The CLI's text ends with one newline of its own, which goes; the value's own stay.
  value="$(aws secretsmanager get-secret-value --region "$region" --secret-id "$arn" ${version:+--version-id "$version"} \
    --query SecretString --output text && printf x)"
  value="${value%x}"
  value="${value%$'\n'}"
  if [ -n "$key" ]; then
    value="$(jq -ej --arg key "$key" '.[$key]' <<<"$value" && printf x)"
    value="${value%x}"
  fi
  given+=("$name=$value")
done <<<"$secret_lines"
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "${image%%/*}"
# Pulled with this script's environment, so a setting of the container's (HOME, DOCKER_CONFIG) never hides the sign-in.
docker pull "$image"
flags=()
if [ "$privileged" = true ]; then flags+=(--privileged); fi
# The Docker CLI reads its own settings from its environment: there, a DOCKER_* of the container's (DOCKER_HOST for its
# sandbox's daemon, DOCKER_CONTEXT, DOCKER_CONFIG, DOCKER_TLS_VERIFY) sent docker run to another daemon, context or TLS.
# Those reach the container through an env file read from a pipe instead, never written to disk; it holds one line a
# setting, so one whose value has a line break stays in the environment. Each other setting is named with -e, its value
# in docker run's environment.
passed=()
own=()
for pair in "${given[@]}"; do
  if [[ "$pair" == DOCKER_* && "${pair#*=}" != *[$'\n\r']* ]]; then
    own+=("$pair")
  else
    passed+=("$pair")
    flags+=(-e "${pair%%=*}")
  fi
done
# Docker found here, as a PATH among the settings is the container's.
docker="$(command -v docker)"
env -- "${passed[@]}" "$docker" run -d --name app --restart unless-stopped --network host -v /srv/work:/srv/work "${flags[@]}" \
  --env-file <(printf '%s\n' "${own[@]}") \
  --log-driver awslogs --log-opt "awslogs-region=$region" --log-opt "awslogs-group=$log_group" \
  --log-opt "awslogs-stream=$service/$V64_INSTANCE_ID" "$image"
until curl -fsS -o /dev/null "http://127.0.0.1:$port$health_path"; do sleep 5; done
# The machine in the deployment's private names while its service runs: a container that adds it once the service's
# port answers (again after a reboot, by Docker's restart policy) and takes it out as Docker stops it at shutdown,
# before the machine's network goes. Nothing is written outside Docker. A registration that fails ends the job, so
# Docker starts it again, rather than leave it waiting unregistered; a stop ends with its deregistration's status.
names="--region $region --service-id $names_service --instance-id $V64_INSTANCE_ID"
docker run -d --name names --restart unless-stopped --stop-timeout 30 --network host --entrypoint /bin/bash "$names_image" -c \
  "until (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; do sleep 5; done
aws servicediscovery register-instance $names --attributes AWS_INSTANCE_IPV4=$V64_PRIVATE_ADDRESS,AWS_INSTANCE_PORT=$port || exit
trap 'aws servicediscovery deregister-instance $names; exit \$?' TERM
while :; do sleep 3600 & wait \$!; done"
aws autoscaling complete-lifecycle-action --region "$region" --auto-scaling-group-name "$group" --lifecycle-hook-name vibe64-ready \
  --instance-id "$V64_INSTANCE_ID" --lifecycle-action-result CONTINUE
