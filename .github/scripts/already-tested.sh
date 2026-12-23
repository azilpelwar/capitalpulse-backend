#!/usr/bin/env bash
# Decides whether a push to main needs its checks. It does not when the push is
# a merged pull request whose last commit passed CI and has exactly the same
# files (git tree) as the merge commit.
#
# Prints `skip=true` or `skip=false` for $GITHUB_OUTPUT and the reason on
# stderr. Any doubt or API error means `skip=false`, so the checks run.
#
# Needs GH_TOKEN (read: contents, pull-requests, actions), GITHUB_REPOSITORY,
# GITHUB_SHA and GITHUB_REF_NAME.
# Try it on an old merge:
#   GITHUB_REPOSITORY=owner/repo GITHUB_REF_NAME=main GITHUB_SHA=<sha> .github/scripts/already-tested.sh
set -uo pipefail

WORKFLOW_FILE=ci.yml
repo="repos/${GITHUB_REPOSITORY}"

run_checks() {
  echo "Running the checks: $1" >&2
  echo 'skip=false'
  exit 0
}

pr=$(gh api "$repo/commits/$GITHUB_SHA/pulls" --jq "
  [.[] | select(.merged_at != null
                and .merge_commit_sha == \"$GITHUB_SHA\"
                and .base.ref == \"$GITHUB_REF_NAME\")][0]
  | select(. != null) | \"\(.number) \(.head.sha)\"") \
  || run_checks 'could not look up the pull request.'
[ -n "$pr" ] || run_checks 'this commit is not a merged pull request.'
read -r number head <<<"$pr"

merge_tree=$(gh api "$repo/git/commits/$GITHUB_SHA" --jq .tree.sha) || run_checks 'could not read the merge commit.'
head_tree=$(gh api "$repo/git/commits/$head" --jq .tree.sha) || run_checks "could not read the last commit of #$number."
if [ -z "$merge_tree" ] || [ "$merge_tree" != "$head_tree" ]; then
  run_checks "#$number was behind $GITHUB_REF_NAME, so the merged files were never tested together."
fi

# A pull request run tests the head merged into the base branch of that moment.
# If the base was switched later, the run may have tested different files.
base_changes=$(gh api "$repo/issues/$number/timeline?per_page=100" --paginate \
  --jq '.[] | select(.event | test("base")) | .event') \
  || run_checks "could not read the history of #$number."
[ -z "$base_changes" ] || run_checks "the base branch of #$number was switched or rewritten."

result=$(gh api "$repo/actions/workflows/$WORKFLOW_FILE/runs?event=pull_request&head_sha=$head&per_page=1" \
  --jq '.workflow_runs[0].conclusion // "unfinished or missing"') \
  || run_checks "could not read the CI result of #$number."
[ "$result" = success ] || run_checks "the last CI run of #$number is: $result."

echo "Skipping the checks: #$number passed CI at $head with exactly these files." >&2
echo 'skip=true'
