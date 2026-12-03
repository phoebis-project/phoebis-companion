#!/usr/bin/env bash
# Takes the run block of one step of the Release workflow out of .github/workflows/release.yml as the file holds it and
# runs it under bash -e in a throwaway directory, with the event's values and the workflow's own env in its environment
# and a GITHUB_OUTPUT file of its own. The cases run the guard's step over a manifest and a changelog that each case
# writes, and the step that decides the catalog's entry over a sample of the catalog's file, since the repository's own
# files and the catalog as they stand reach no refusal of either. No case runs a step that calls GitHub. Each read of
# the workflow goes through the yaml module of python3 and through yq where the host holds both, and a read whose two
# texts differ ends the script. A host or a runner image that holds one of the two reads through that one, and the last
# line names each reader that read. yq is the tool of github.com/mikefarah/yq here, and a jq wrapper of that name counts
# as none.
set -euo pipefail

here=$(cd "$(dirname "$0")/../.." && pwd)
workflow="$here/.github/workflows/release.yml"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL $1" >&2; exit 1; }

# The readers that this host holds, in the order in which the last line names them.
readers=()
if python3 -I -c 'import yaml' 2> /dev/null; then readers+=("python3 yaml"); fi
# The yq arm speaks the dialect of github.com/mikefarah/yq. A jq wrapper of the same name, such as the one that Debian's
# package installs, has no strenv, so it reads nothing here.
if command -v yq > /dev/null && [ "$(probe=ok yq -n 'strenv(probe)' 2> /dev/null)" = ok ]; then readers+=(yq); fi
[ "${#readers[@]}" -gt 0 ] || fail "neither the yaml module of python3 nor yq reads the workflow"

# Runs one read of the workflow through each reader of the host and prints its text. Fails where two readers print
# different texts, so a filter of one reader that selects another value ends the script on a host that holds both.
both() {
  local what=$1 module_arm=$2 yq_arm=$3 reader text first
  shift 3
  for reader in "${readers[@]}"; do
    case $reader in
      yq) text=$("$yq_arm" "$@") || exit 1 ;;
      *) text=$("$module_arm" "$@") || exit 1 ;;
    esac
    if [ "$reader" = "${readers[0]}" ]; then
      first=$text
    elif [ "$text" != "$first" ]; then
      fail "the readers differ on $what"
    fi
  done
  printf '%s\n' "$first"
}

block_module() {
  python3 -I - "$workflow" "$1" "$2" <<'PY'
import sys

import yaml

file, job, step = sys.argv[1:4]
with open(file, encoding="utf-8") as handle:
    steps = yaml.safe_load(handle)["jobs"][job]["steps"]
if step.startswith("~"):
    blocks = [entry["run"] for entry in steps if step[1:] in entry.get("run", "")]
else:
    blocks = [entry["run"] for entry in steps if entry.get("id") == step and "run" in entry]
if len(blocks) != 1:
    sys.exit(f"{file}: the job {job} holds {len(blocks)} run blocks for {step}")
sys.stdout.write(blocks[0])
PY
}

# The values reach yq through the environment, so no text of a selector is read as part of the expression. A step with
# no run is left out ahead of contains, since the manual does not say what contains answers for a null.
block_yq() {
  local job=$1 step=$2 filter count
  if [[ $step == "~"* ]]; then
    filter='select(has("run")) | select(.run | contains(strenv(text)))'
  else
    filter='select(has("run") and .id == strenv(step))'
  fi
  count=$(job=$job step=$step text=${step:1} yq "[.jobs[strenv(job)].steps[] | $filter] | length" "$workflow")
  [ "$count" = 1 ] || fail "$workflow: the job $job holds $count run blocks for $step"
  job=$job step=$step text=${step:1} yq ".jobs[strenv(job)].steps[] | $filter | .run" "$workflow"
}

env_module() {
  python3 -I - "$workflow" "$1" <<'PY'
import sys

import yaml

file, name = sys.argv[1:3]
with open(file, encoding="utf-8") as handle:
    sys.stdout.write(yaml.safe_load(handle)["env"][name])
PY
}

# The name reaches yq through the environment, as a selector does in block_yq. -e ends the read on a missing key, as the
# module's arm does.
env_yq() { name=$1 yq -e '.env[strenv(name)]' "$workflow"; }

# Prints the run block of one step of a job. The selector is the step's id, or ~<text> for the one run block of the
# job that holds the text. Fails where the job holds no such block or more than one.
block() { both "the run block $2 of the job $1" block_module block_yq "$@"; }

top_env() { both "the value $1 of the workflow's env" env_module env_yq "$@"; }

# A run on GitHub hands each step the workflow's own env, so the script reads its three values from the workflow and
# hands them to each block. The blocks of the cases read ENTRY and VERSION_CORE, and a case fails where the version's
# pattern changes.
catalog_file=$(top_env CATALOG_FILE)
entry=$(top_env ENTRY)
version_core=$(top_env VERSION_CORE)

# Makes a throwaway tree and prints its path: a .claude-plugin/plugin.json with the version and a description of one
# line, and a docs/site/changelog.md with one line "## <heading>" per heading. jq writes the version, so a case can
# state one that holds a line break.
new_tree() {
  local tree heading
  tree=$(mktemp -d "$tmp/tree.XXXXXX")
  mkdir -p "$tree/.claude-plugin" "$tree/docs/site"
  jq -n --arg version "$1" '{description: "An invented description of one line", version: $version}' \
    > "$tree/.claude-plugin/plugin.json"
  shift
  : > "$tree/docs/site/changelog.md"
  for heading in "$@"; do
    echo "## $heading" >> "$tree/docs/site/changelog.md"
  done
  echo "$tree"
}

# Makes a directory with the sample of the catalog's file as old.json, the file that the step read leaves on GitHub, and
# prints its path. The entry carries the workflow's own name, an invented address, the ref that the first argument gives
# as JSON and the commit that the second gives, with an invented commit where a case gives none.
new_catalog() {
  local dir
  dir=$(mktemp -d "$tmp/catalog.XXXXXX")
  jq -n --arg name "$entry" --argjson ref "$1" --arg sha "${2:-89abcdef0123456789abcdef0123456789abcdef}" '{plugins: [{
    name: $name,
    description: "An earlier description",
    source: {source: "url", url: "https://git.example/example-owner/earlier.git", ref: $ref, sha: $sha}
  }]}' > "$dir/old.json"
  echo "$dir"
}

# Runs a block file under bash -e inside a directory. GITHUB_OUTPUT is the emptied file $tmp/output, the three values of
# the workflow's env are the ones read above, and each NAME=value joins the environment. Sets $status to the block's own
# status. The block's own lines go to $tmp/block.log, which expect_status prints where the status differs.
run_block() {
  local file=$1 dir=$2
  shift 2
  : > "$tmp/output"
  status=0
  env -C "$dir" GITHUB_OUTPUT="$tmp/output" CATALOG_FILE="$catalog_file" ENTRY="$entry" \
    VERSION_CORE="$version_core" "$@" bash -e "$file" > "$tmp/block.log" 2>&1 || status=$?
}

# FAIL <case> where $status differs.
expect_status() {
  if [ "$status" != "$2" ]; then
    cat "$tmp/block.log" >&2
    fail "$1 ended with status $status"
  fi
}

# FAIL <case> where $tmp/output holds no line equal to <line>.
expect_output() {
  grep -Fqx -- "$2" "$tmp/output" || fail "$1 wrote no line $2"
}

# FAIL <case> where $tmp/output holds a line equal to <line>.
expect_no_output() {
  if grep -Fqx -- "$2" "$tmp/output"; then fail "$1 wrote the line $2"; fi
}

block guard decide > "$tmp/decide.sh"

# The changelog holds a prerelease's section alone, whose heading starts with the heading of the full version.
tree=$(new_tree 0.2.0 0.2.0-rc.1)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.2.0 over a changelog with the section 0.2.0-rc.1 alone" 1
tree=$(new_tree 0.2.0 0.2.0)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.2.0 over a changelog with its section" 0
expect_output "a dispatch of 0.2.0 over a changelog with its section" version=0.2.0

# Each tree holds its version's section, so the form alone decides.
tree=$(new_tree 01.2.3 01.2.3)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 01.2.3" 1
tree=$(new_tree 0.1.0-rc.01 0.1.0-rc.01)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1.0-rc.01" 1
tree=$(new_tree 0.1.0-rc..1 0.1.0-rc..1)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1.0-rc..1" 1
tree=$(new_tree 0a1.0 0a1.0)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0a1.0" 1
tree=$(new_tree 0.1a0 0.1a0)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1a0" 1
tree=$(new_tree 0.1.0-rc+1 0.1.0-rc+1)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1.0-rc+1" 1
tree=$(new_tree 0.1.0rc1 0.1.0rc1)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1.0rc1" 1
tree=$(new_tree 0.2.0-rc.1 0.2.0-rc.1)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.2.0-rc.1" 0
expect_output "a dispatch of 0.2.0-rc.1" version=0.2.0-rc.1

# Bash drops a line break at the end of a command substitution, so a block that read the version with no marker behind
# it would take this one as 0.2.0.
tree=$(new_tree $'0.2.0\n' 0.2.0)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of a version that ends in a line break" 1

# The form refuses a leading zero in the second and the third number as well, and each tree holds its version's section,
# so the form alone decides.
tree=$(new_tree 0.01.0 0.01.0)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.01.0" 1
tree=$(new_tree 0.1.01 0.1.01)
run_block "$tmp/decide.sh" "$tree" EVENT=workflow_dispatch PRERELEASE= TAG=
expect_status "a dispatch of 0.1.01" 1

# A published release takes the guard's other arm. Each tree passes each test of that arm but the one that its case
# names.
tree=$(new_tree 0.1.1 0.2.0)
run_block "$tmp/decide.sh" "$tree" EVENT=release PRERELEASE=false TAG=0.2.0
expect_status "a release of 0.2.0 over a manifest that states 0.1.1" 1
tree=$(new_tree 0.2.0 0.1.1)
run_block "$tmp/decide.sh" "$tree" EVENT=release PRERELEASE=false TAG=0.2.0
expect_status "a release of 0.2.0 over a changelog with the section 0.1.1 alone" 1

# The catalog job runs for a release whose guard wrote full=true, so a release marked as a prerelease has to write
# full=false.
tree=$(new_tree 0.2.0 0.2.0)
run_block "$tmp/decide.sh" "$tree" EVENT=release PRERELEASE=false TAG=0.2.0
expect_status "a full release of 0.2.0" 0
expect_output "a full release of 0.2.0" full=true
run_block "$tmp/decide.sh" "$tree" EVENT=release PRERELEASE=true TAG=0.2.0
expect_status "a release of 0.2.0 marked as a prerelease" 0
expect_output "a release of 0.2.0 marked as a prerelease" full=false

# A tag with a suffix names a prerelease whether or not the release carries the mark, so the guard writes full=false.
tree=$(new_tree 0.2.0-rc.1 0.2.0-rc.1)
run_block "$tmp/decide.sh" "$tree" EVENT=release PRERELEASE=false TAG=0.2.0-rc.1
expect_status "a release of 0.2.0-rc.1 that is not marked as a prerelease" 0
expect_output "a release of 0.2.0-rc.1 that is not marked as a prerelease" full=false

block catalog entry > "$tmp/entry.sh"

# The run's commit and address differ from the ones that new_catalog invents for a sample, so a read of the written
# entry can tell the run's values from the earlier ones.
run_entry() {
  run_block "$tmp/entry.sh" "$1" DESCRIPTION="An invented description of one line" EVENT="$2" \
    SHA=0123456789abcdef0123456789abcdef01234567 TAG="$3" URL=https://git.example/example-owner/example.git
}

dir=$(new_catalog false)
run_entry "$dir" workflow_dispatch 0.2.0
expect_status "a dispatch over a catalog whose ref is false" 1
dir=$(new_catalog '"0.1.0\n0.1.1"')
run_entry "$dir" workflow_dispatch 0.2.0
expect_status "a dispatch over a catalog whose ref holds two lines" 1

# The catalog moves forward alone: a release behind it is refused, and a dry run prints the line and stays green.
dir=$(new_catalog '"0.3.0"')
run_entry "$dir" release 0.2.0
expect_status "a release of 0.2.0 over a catalog that names 0.3.0" 1
run_entry "$dir" workflow_dispatch 0.2.0
expect_status "a dispatch of 0.2.0 over a catalog that names 0.3.0" 0
dir=$(new_catalog '"0.1.1"')
run_entry "$dir" release 0.2.0
expect_status "a release of 0.2.0 over a catalog that names 0.1.1" 0
expect_output "a release of 0.2.0 over a catalog that names 0.1.1" write=true
# The write step uploads new.json as the block leaves it, so the entry's source has to hold the release's tag and the
# run's commit, and none of the catalog's earlier values.
jq -e --arg name "$entry" '.plugins[] | select(.name == $name) | .source == {source: "url",
  url: "https://git.example/example-owner/example.git", ref: "0.2.0",
  sha: "0123456789abcdef0123456789abcdef01234567"}' "$dir/new.json" > /dev/null \
  || fail "a release of 0.2.0 over a catalog that names 0.1.1 wrote another source"

# A tag with a suffix names a prerelease, whose release leaves the catalog where it is, so the step ends green and hands
# the write step no line.
dir=$(new_catalog '"0.1.1"')
run_entry "$dir" release 0.2.0-rc.1
expect_status "a release of 0.2.0-rc.1 over a catalog that names 0.1.1" 0
expect_no_output "a release of 0.2.0-rc.1 over a catalog that names 0.1.1" write=true

# A catalog that names the tag at the run's commit is one that this release's run wrote already, so a second run of the
# job ends green.
dir=$(new_catalog '"0.2.0"' 0123456789abcdef0123456789abcdef01234567)
run_entry "$dir" release 0.2.0
expect_status "a release of 0.2.0 over a catalog that names 0.2.0 at the run's commit" 0

# Where the catalog names the tag at another commit, the tag moved behind the catalog, and the release stops red at the
# check that the catalog moves forward alone.
dir=$(new_catalog '"0.2.0"')
run_entry "$dir" release 0.2.0
expect_status "a release of 0.2.0 over a catalog that names 0.2.0 at another commit" 1

# Versions rank by their numbers, so 0.10.0 is above 0.9.0, where a sort by text puts it below.
dir=$(new_catalog '"0.9.0"')
run_entry "$dir" release 0.10.0
expect_status "a release of 0.10.0 over a catalog that names 0.9.0" 0

# The line names each reader that read, so a log shows whether a run compared the two.
names=${readers[0]}
[ "${#readers[@]}" -eq 1 ] || names="$names and ${readers[1]}"
echo "release-workflow: ok ($names)"
