# Market data jobs

One image, `capitalpulse-market-data`, three commands: `sync`, `portfolio-snapshot`, `backfill`. The state machine `capitalpulse-nightly-jobs` runs `sync`, then `portfolio-snapshot` only when that container exits 0. Exit 0 is succeeded or partial. Exit 1 is failed. The snapshot task also refuses to start unless today's `market_data_sync` row is `succeeded` or `partial`.

Region is `us-east-1`. The tasks run in the default VPC with a public IP. This stack does not create a NAT gateway and does not remove the Postgres `0.0.0.0/0` rule. It adds a second ingress, TCP 5432 from `capitalpulse-jobs-sg`. That task security group allows no inbound traffic. Outbound is the VPC default, which is all traffic.

Container name on both task definitions is `market-data`. One-off overrides use that name. `backfill` must use the sync task definition, because that definition is the one that receives `TIINGO_API_KEY` and `ALPHA_VANTAGE_API_KEY`.

## What `runTask.sync` does with a non-zero exit

[Run Amazon ECS or Fargate tasks with Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html) says `arn:aws:states:::ecs:runTask.sync` waits until the task finishes. The only failure that page defines is a non-empty `Failures` array on the `RunTask` response, which means ECS never started the task. For Run a Job (`.sync`), that fails the state with `AmazonECS.Unknown`. `Failures` is a placement failure, not a container exit code.

The page does not say that a container which started and then exited non-zero fails the Task state. A stopped task is a completed job from the integration's point of view. ECS also omits `ExitCode` when the container never started (image pull, a missing SSM parameter, `ResourceInitializationError`). The task states store the whole task at `$.task` and do not use `ResultSelector`. `CheckSyncExit` and `CheckSnapshotExit` treat a missing `$.task.Containers[0].ExitCode`, or any value other than 0, as failure. Exit 0 continues.

`States.TaskFailed` is still retried once on the sync state, 300 seconds later. That covers integration failures, not the exit-code branch. Both task states `Catch` `States.ALL` into `NotifyFailure` with `ResultPath: $.error`. On that path `$.task` is absent. `States.ALL` does not catch `States.Runtime`. If a non-zero exit is ever reported as `States.TaskFailed`, the sync retry runs once and the `Catch` still sends the email.

## 1. Look up the existing resources

```bash
export AWS_REGION=us-east-1

VPC_ID=$(aws ec2 describe-vpcs \
  --region "$AWS_REGION" \
  --filters Name=isDefault,Values=true \
  --query 'Vpcs[0].VpcId' \
  --output text)
echo "VPC_ID=$VPC_ID"

SUBNET_IDS=$(aws ec2 describe-subnets \
  --region "$AWS_REGION" \
  --filters Name=vpc-id,Values="$VPC_ID" Name=map-public-ip-on-launch,Values=true \
  --query 'Subnets[].SubnetId' \
  --output text | tr '\t' ',')
echo "SUBNET_IDS=$SUBNET_IDS"
```

`SUBNET_IDS` must be at least two ids. These are the default-VPC public subnets. `AssignPublicIp=ENABLED` plus a route to the internet gateway is the outbound path. Do not add a NAT gateway.

```bash
aws ec2 describe-instances \
  --region "$AWS_REGION" \
  --filters Name=tag:Name,Values=capitalpulse-postgres Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].{InstanceId:InstanceId,PrivateIp:PrivateIpAddress,PublicIp:PublicIpAddress,SecurityGroups:SecurityGroups}' \
  --output json
```

`DB_HOST` is `PrivateIp`. `POSTGRES_SG_ID` is the group named `capitalpulse-postgres-sg`. `PublicIp` is the Elastic IP, used later from a laptop. The tasks do not use it.

```bash
export DB_HOST=<private ip>
export POSTGRES_SG_ID=<sg-...>
export DB_PUBLIC_IP=<elastic ip>
```

## 2. Create the SSM parameters

CloudFormation cannot create `SecureString` parameters. Create them before the first task run. The stack can deploy before they exist; a task fails at startup if they are missing.

`read -s` keeps the value out of shell history. It is still an argument of the `aws` process for the duration of the call.

```bash
put_secret() {
  local name="$1" prompt="$2" value
  read -r -s -p "$prompt" value
  echo
  aws ssm put-parameter \
    --region "$AWS_REGION" \
    --name "$name" \
    --type SecureString \
    --value "$value"
  unset value
}

put_secret /capitalpulse/jobs/db-password "DB password: "
put_secret /capitalpulse/jobs/tiingo-api-key "Tiingo API key: "
put_secret /capitalpulse/jobs/alpha-vantage-api-key "Alpha Vantage API key: "
put_secret /capitalpulse/jobs/logo-dev-secret-key "Logo.dev secret key (sk_...): "
unset -f put_secret
```

These use the AWS-managed key `alias/aws/ssm` (no `--key-id`). The execution role is granted `ssm:GetParameters` only. A customer-managed key also needs `kms:Decrypt` on that role.

To rotate a value, add `--overwrite`.

## 3. First deploy

Leave the schedule off. The task definitions may reference `:latest` before the image exists. That is valid until a task runs. The pre-push test is the one execution that should run before the image exists.

Order:

1. Deploy the stack (creates the ECR repository).
2. Confirm the SNS email.
3. Pre-push failure test, below. Do this before pushing the image.
4. Push the image (next section).
5. Run the state machine by hand (section 5).

```bash
export ALERT_EMAIL=<you@example.com>
export SCHEDULE_STATE=DISABLED
export IMAGE_TAG=latest

infrastructure/deploy-market-data-jobs.sh
```

Required environment: `VPC_ID`, `SUBNET_IDS`, `DB_HOST`, `POSTGRES_SG_ID`, `ALERT_EMAIL`. Optional: `IMAGE_TAG` (default `latest`), `SCHEDULE_STATE` (default `DISABLED`), `AWS_REGION` (default `us-east-1`). `DbPort`, `DbName`, and `DbUser` stay at the template defaults (`5432`, `portfolio_ai`, `portfolio_user`).

Confirm the subscription email before any failure test. A publish to an unconfirmed subscription does not arrive.

```bash
TOPIC_ARN=$(aws sns list-topics \
  --region "$AWS_REGION" \
  --query "Topics[?ends_with(TopicArn, ':capitalpulse-jobs-alerts')].TopicArn" \
  --output text)
aws sns list-subscriptions-by-topic \
  --region "$AWS_REGION" \
  --topic-arn "$TOPIC_ARN" \
  --query 'Subscriptions[].{Endpoint:Endpoint,Pending:PendingConfirmation}' \
  --output table
```

`Pending` must be `False` after you confirm.

Stack outputs, used below:

```bash
output() {
  aws cloudformation describe-stacks \
    --region "$AWS_REGION" \
    --stack-name capitalpulse-market-data-jobs \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" \
    --output text
}

REPOSITORY_URI=$(output RepositoryUri)
CLUSTER_NAME=$(output ClusterName)
STATE_MACHINE_ARN=$(output StateMachineArn)
SYNC_TASK_DEFINITION_ARN=$(output SyncTaskDefinitionArn)
SNAPSHOT_TASK_DEFINITION_ARN=$(output SnapshotTaskDefinitionArn)
TASK_SG_ID=$(output TaskSecurityGroupId)
TASK_SUBNET_IDS=$(output SubnetIds)
echo "$REPOSITORY_URI"
echo "$STATE_MACHINE_ARN"
```

`run-task` with the family name (`capitalpulse-market-data-sync` or `capitalpulse-portfolio-snapshot`) uses the latest active revision. The output ARNs are the revisions this deploy registered.

### Pre-push failure test

Start one execution before `push-image.sh`. `:latest` is not in the repository, so the sync task stops without an exit code. `CheckSyncExit` takes the `IsPresent` branch to `NotifyFailure`. That sends the email. The execution then ends in the `Failed` state.

Expect `status` `FAILED`, `error` `NightlyJobsFailed`, and `cause` `Check job_runs and CloudWatch log group /capitalpulse/market-data`. That is the `Failed` state. A `States.Runtime` error means the exit-code path still threw. The email subject is `capitalpulse nightly jobs failed`. This run does not pull an image, so it has no Fargate duration beyond the failed start.

```bash
EXECUTION_ARN=$(aws stepfunctions start-execution \
  --region "$AWS_REGION" \
  --state-machine-arn "$STATE_MACHINE_ARN" \
  --name "pre-push-$(date -u +%Y%m%dT%H%M%SZ)" \
  --input '{}' \
  --query executionArn \
  --output text)
echo "$EXECUTION_ARN"

while true; do
  STATUS=$(aws stepfunctions describe-execution \
    --region "$AWS_REGION" \
    --execution-arn "$EXECUTION_ARN" \
    --query status \
    --output text)
  echo "$(date -u +%H:%M:%S) $STATUS"
  case "$STATUS" in
    SUCCEEDED|FAILED|TIMED_OUT|ABORTED) break ;;
  esac
  sleep 30
done

aws stepfunctions describe-execution \
  --region "$AWS_REGION" \
  --execution-arn "$EXECUTION_ARN" \
  --query '{status:status,error:error,cause:cause}' \
  --output json
```

## 4. Push the image

Commit first. `push-image.sh` exits if `git status --porcelain jobs/market-data` prints anything, including untracked files, so the tag is the commit that produced the image.

```bash
git status --porcelain jobs/market-data
jobs/market-data/scripts/push-image.sh
```

Arguments, or the same names as environment variables: `AWS_REGION` (default `us-east-1`), `AWS_ACCOUNT_ID` (default from `aws sts get-caller-identity`). The script logs in, then:

```bash
docker buildx build --platform linux/arm64 \
  -t <account>.dkr.ecr.us-east-1.amazonaws.com/capitalpulse-market-data:<short-sha> \
  -t <account>.dkr.ecr.us-east-1.amazonaws.com/capitalpulse-market-data:latest \
  --push jobs/market-data
```

If buildx reports that the current driver cannot `--push`, create a builder once and rerun the script:

```bash
docker buildx create --name capitalpulse --use --driver docker-container
```

## 5. Manual run

```bash
EXECUTION_ARN=$(aws stepfunctions start-execution \
  --region "$AWS_REGION" \
  --state-machine-arn "$STATE_MACHINE_ARN" \
  --name "manual-$(date -u +%Y%m%dT%H%M%SZ)" \
  --input '{}' \
  --query executionArn \
  --output text)
echo "$EXECUTION_ARN"

while true; do
  STATUS=$(aws stepfunctions describe-execution \
    --region "$AWS_REGION" \
    --execution-arn "$EXECUTION_ARN" \
    --query status \
    --output text)
  echo "$(date -u +%H:%M:%S) $STATUS"
  case "$STATUS" in
    SUCCEEDED|FAILED|TIMED_OUT|ABORTED) break ;;
  esac
  sleep 30
done
```

Sync is allowed 3600 seconds per attempt and one retry, 300 seconds later, on `ECS.AmazonECSException` or `States.TaskFailed`. The snapshot is allowed 900 seconds and is not retried. A full run is several minutes, not the whole timeout.

While a task is in `RUNNING`, section 6's `pg_stat_activity` query shows the application name. Sync and snapshot do not overlap.

## 6. Verify

Execution status is `SUCCEEDED`.

```bash
aws stepfunctions describe-execution \
  --region "$AWS_REGION" \
  --execution-arn "$EXECUTION_ARN" \
  --query '{status:status,error:error,cause:cause}' \
  --output json

aws logs tail /capitalpulse/market-data --since 30m --region "$AWS_REGION"
```

From a laptop, Postgres is the Elastic IP, not `DB_HOST`. The security group still allows `0.0.0.0/0`. The password is read from SSM inside the command, so it is not stored in shell history.

```bash
PGPASSWORD="$(aws ssm get-parameter \
  --region "$AWS_REGION" \
  --name /capitalpulse/jobs/db-password \
  --with-decryption \
  --query Parameter.Value \
  --output text)" \
psql "host=${DB_PUBLIC_IP} port=5432 dbname=portfolio_ai user=portfolio_user sslmode=disable" \
  -c "SELECT job_name, run_date, status, started_at, finished_at, left(coalesce(error, ''), 200) AS error
      FROM job_runs
      WHERE job_name IN ('market_data_sync', 'portfolio_snapshot')
        AND run_date = (now() AT TIME ZONE 'America/Toronto')::date
      ORDER BY id DESC;"
```

Expect one `market_data_sync` row and one `portfolio_snapshot` row for today in `America/Toronto`. `status` is `succeeded` or `partial`, not `failed`.

During the run, this shows one name at a time. Sync uses `capitalpulse-market-data`. The snapshot uses `capitalpulse-portfolio-snapshot`. `usename` is `portfolio_user`.

```bash
PGPASSWORD="$(aws ssm get-parameter \
  --region "$AWS_REGION" \
  --name /capitalpulse/jobs/db-password \
  --with-decryption \
  --query Parameter.Value \
  --output text)" \
psql "host=${DB_PUBLIC_IP} port=5432 dbname=portfolio_ai user=portfolio_user sslmode=disable" \
  -c "SELECT application_name, usename
      FROM pg_stat_activity
      WHERE application_name IN ('capitalpulse-market-data', 'capitalpulse-portfolio-snapshot');"
```

## 7. Failure-path test

Do not edit the stack, the task definitions, or the schedule to run this.

`NotifyFailure` and the two CloudWatch alarms are what send mail. A standalone `aws ecs run-task` does not publish to `capitalpulse-jobs-alerts`. Use the state machine for the email, and `run-task` only to prove the container exits 1.

SNS path: start an execution, stop the running task, and wait for `FAILED`. Do this with the schedule still disabled and no other job running in the cluster; `stop-task` stops whichever task is `RUNNING`. Stopping the task does not change the template. The container exits non-zero, or the integration reports `States.TaskFailed`. Either `CheckSyncExit` or the `Catch` reaches `NotifyFailure`. Confirm the email. Subject is `capitalpulse nightly jobs failed`. The body is one line: failed step, execution id, `Check job_runs and CloudWatch log group /capitalpulse/market-data`, then the state JSON. That JSON has `task.Containers[0].ExitCode` when the task returned, or `error.Cause` on the catch path.

The `Failed` state also increments `ExecutionsFailed`, so the alarm can send a second copy of the same failure.

```bash
EXECUTION_ARN=$(aws stepfunctions start-execution \
  --region "$AWS_REGION" \
  --state-machine-arn "$STATE_MACHINE_ARN" \
  --name "failure-$(date -u +%Y%m%dT%H%M%SZ)" \
  --input '{}' \
  --query executionArn \
  --output text)

TASK_ARN=""
for _ in $(seq 1 30); do
  TASK_ARN=$(aws ecs list-tasks \
    --region "$AWS_REGION" \
    --cluster "$CLUSTER_NAME" \
    --desired-status RUNNING \
    --query 'taskArns[0]' \
    --output text)
  if [[ -n "$TASK_ARN" && "$TASK_ARN" != "None" ]]; then
    break
  fi
  sleep 10
done
if [[ -z "$TASK_ARN" || "$TASK_ARN" == "None" ]]; then
  echo "no running task; describe the execution before stopping anything" >&2
else
  echo "stopping $TASK_ARN"
  aws ecs stop-task \
    --region "$AWS_REGION" \
    --cluster "$CLUSTER_NAME" \
    --task "$TASK_ARN" \
    --reason "failure-path test"
fi
```

Then poll `describe-execution` as in section 5 until `FAILED`. If the process is killed after it inserted `job_runs`, that row can stay `running`. It does not satisfy the snapshot gate, which only accepts `succeeded` or `partial`.

Container exit, no email: run the snapshot task on a day when today's `market_data_sync` is not `succeeded` or `partial`. After section 5 has already succeeded today, this command would succeed and write snapshots. Use it only on a day that has no successful sync, or use the `DB_HOST` override instead.

```bash
aws ecs run-task \
  --region "$AWS_REGION" \
  --cluster "$CLUSTER_NAME" \
  --task-definition capitalpulse-portfolio-snapshot \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${TASK_SUBNET_IDS}],securityGroups=[${TASK_SG_ID}],assignPublicIp=ENABLED}" \
  --overrides '{"containerOverrides":[{"name":"market-data","command":["portfolio-snapshot"]}]}'
```

Wrong host, any day. `127.0.0.1` is refused immediately inside the task. `connectionTimeoutMillis` is 15 seconds, so `192.0.2.1` fails instead of sitting until the task timeout. This override does not write `job_runs`.

```bash
aws ecs run-task \
  --region "$AWS_REGION" \
  --cluster "$CLUSTER_NAME" \
  --task-definition capitalpulse-market-data-sync \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${TASK_SUBNET_IDS}],securityGroups=[${TASK_SG_ID}],assignPublicIp=ENABLED}" \
  --overrides '{"containerOverrides":[{"name":"market-data","command":["sync"],"environment":[{"name":"DB_HOST","value":"127.0.0.1"}]}]}'
```

Confirm the exit code:

```bash
aws ecs describe-tasks \
  --region "$AWS_REGION" \
  --cluster "$CLUSTER_NAME" \
  --tasks <task-arn> \
  --query 'tasks[0].containers[0].exitCode' \
  --output text
```

Expect `1`.

## 8. Enable the schedule

Redeploy after the manual run is `SUCCEEDED` and the SNS subscription is confirmed. `IMAGE_TAG` defaults to `latest`, which is what the task definitions already pull.

```bash
export SCHEDULE_STATE=ENABLED
infrastructure/deploy-market-data-jobs.sh
```

The schedule is `cron(30 19 ? * MON-FRI *)` in `America/Toronto`, flexible window off, scheduler retries 0. 19:30 Toronto is 3.5 hours after the 16:00 ET cash close, both on EST and EDT.

## 9. One-off commands later

Family name, so this uses the latest revision. Network values are the stack outputs.

```bash
aws ecs run-task \
  --region "$AWS_REGION" \
  --cluster "$CLUSTER_NAME" \
  --task-definition capitalpulse-market-data-sync \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${TASK_SUBNET_IDS}],securityGroups=[${TASK_SG_ID}],assignPublicIp=ENABLED}" \
  --overrides '{"containerOverrides":[{"name":"market-data","command":["backfill","--days","365","--market","IN","--symbols","NEWSTOCK"]}]}'
```

The image entrypoint stays `node dist/index.js`. `command` replaces the arguments. Do not use the snapshot task definition for `backfill`; it does not have the provider keys.

## 10. Deploying new code

Commit, then run `jobs/market-data/scripts/push-image.sh`. The task definitions reference `:latest`. Fargate pulls that tag when the task starts, so the next scheduled or manual run uses the new image. No stack update is required unless the task definition itself should change (environment, secrets, CPU, or a pinned tag).

## 11. Costs

Estimate, not a measurement. Fargate on ARM at 0.25 vCPU and 0.5 GB for a few minutes per weekday, a public IPv4 address while the task is running, ECR storage for the retained images, and CloudWatch logs kept 30 days. Expect cents per month. At one weekday execution, Step Functions stays inside the free tier.

## 12. Security logos

The `capitalpulse-security-logos` task runs `logos` daily at 21:30 America/Toronto from its own EventBridge schedule (`capitalpulse-security-logos`, same `ScheduleState` as the others). It is not part of the nightly state machine, so a logo failure never affects prices or snapshots. Logos land in the public bucket `capitalpulse-logos-<account id>` under `logos/` and are served from its S3 URL (or `LogoPublicBaseUrl` if set).

Setup, once:

1. Sign up at logo.dev (free Community plan: about $5 of API credit a month, which is roughly 250 logo lookups). Copy the **secret** key (`sk_…`), not the publishable one.
2. `put_secret /capitalpulse/jobs/logo-dev-secret-key "Logo.dev secret key (sk_...): "` (section 2).
3. Check account-level S3 Block Public Access is off for policies, or the bucket policy will fail to apply: `aws s3control get-public-access-block --account-id "$ACCOUNT_ID"`. `BlockPublicPolicy` / `RestrictPublicBuckets` must be false (or the call returns NoSuchPublicAccessBlockConfiguration).
4. Apply migration `009_security_logos.sql`, deploy the stack (section 3 script), and push the image (section 4).
5. First run by hand, same as section 9 with `--task-definition capitalpulse-security-logos` and no overrides. Logs: stream prefix `security-logos` in `/capitalpulse/market-data`.

The same run also fills logos for the banks and brokers on Add connection (`institutions.domain` → `institutions.logo_url`, migration 016). Institutions go first; they are about 30 lookups once, then one refresh per row every 180 days.

Check: `SELECT id, domain, logo_url, logo_checked_at FROM institutions ORDER BY sort_order;` and `SELECT symbol, logo_url, logo_checked_at FROM securities ORDER BY logo_checked_at DESC NULLS LAST LIMIT 20;` and the latest `job_runs` row with `job_name = 'security_logos'`.

Cost: one short Fargate task a day (cents a month), S3 storage of a few MB, and GET requests per logo view (browsers cache them for a year). Logo.dev stays on the free plan as long as `LOGO_MONTHLY_CALL_BUDGET` (default 200) holds.

