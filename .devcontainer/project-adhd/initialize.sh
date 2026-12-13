#!/usr/bin/env bash
# Runs on the host before the Dev Container is built (initializeCommand).
# Host code: must stay bash 3.2-compatible with BSD or GNU userland.
set -euo pipefail

LC_ALL=C
export LC_ALL

die() {
  printf 'initialize.sh: %s\n' "$*" >&2
  exit 1
}

canonical_directory() {
  local directory=$1

  [[ -d "$directory" ]] || return 1
  (
    cd -P -- "$directory" 2>/dev/null || exit 1
    pwd -P
  )
}

short_hash() {
  local digest

  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(printf '%s' "$1" | sha256sum 2>/dev/null) || return 1
  else
    digest=$(printf '%s' "$1" | shasum -a 256 2>/dev/null) || return 1
  fi
  digest=${digest%% *}
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "${digest:0:8}"
}

if (( $# > 1 )); then
  die 'expected at most one workspace root argument'
fi

if (( $# == 1 )); then
  workspace_root=$1
else
  if ! workspace_root=$(git rev-parse --show-toplevel 2>/dev/null); then
    die 'current directory is not a Git repository'
  fi
fi

if [[ -z "$workspace_root" || ! -d "$workspace_root" ]]; then
  die "workspace root is not a directory: $workspace_root"
fi

# Must equal the Dev Containers ${localWorkspaceFolderBasename}, so it is taken
# from the path as given, before symlinks are resolved.
workspace_name=${workspace_root%/}
workspace_name=${workspace_name##*/}
if [[ -z "$workspace_name" ]]; then
  die "unable to derive a workspace name from: $workspace_root"
fi
# WORKSPACE_NAME goes unquoted into Compose's .env, where these characters are
# interpolated or start a comment, and a colon splits the bind-mount syntax.
case "$workspace_name" in
  *'$'*|*'"'*|*"'"*|*\\*|*' #'*|*:*)
    die "the folder name '$workspace_name' contains \$, a quote, a backslash, ' #', or a colon; rename the folder"
    ;;
esac

if ! workspace_root=$(canonical_directory "$workspace_root"); then
  die "unable to resolve workspace root: $workspace_root"
fi

if ! devcontainer_dir=$(canonical_directory "$(dirname "${BASH_SOURCE[0]}")"); then
  die 'unable to resolve the initializer directory'
fi

# attach_mode: the mode adhd recorded in its marker; empty when there is none
# (this repository's own runtime, or a tracked runtime committed without one).
attach_mode=
if [[ -f "$devcontainer_dir/.adhd" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      mode=*)
        attach_mode=${line#mode=}
        break
        ;;
    esac
  done < "$devcontainer_dir/.adhd"
fi

# git_common_directory <root>: prints the canonical Git common directory.
git_common_directory() {
  local root=$1 reported candidate

  reported=$(git -C "$root" rev-parse --git-common-dir 2>/dev/null) || return 1
  if [[ "$reported" == /* ]]; then
    candidate=$reported
  else
    candidate=$root/$reported
  fi
  canonical_directory "$candidate"
}

# A workspace is a plain folder of repositories: it needs no Git at its root.
# Its identity is its own canonical path; a repository that happens to sit at
# the root (a wrapper being migrated) only lends its recorded prefix.
git_common_dir=
root_canonical_state=
if [[ "$attach_mode" == workspace ]]; then
  case "$devcontainer_dir/" in
    "$workspace_root"/*) ;;
    *) die "initializer is not inside the workspace $workspace_root: $devcontainer_dir" ;;
  esac
  project_root=$workspace_root
  identity_source=$workspace_root
  if root_top=$(git -C "$workspace_root" rev-parse --show-toplevel 2>/dev/null) &&
    root_top=$(canonical_directory "$root_top") && [[ "$root_top" == "$workspace_root" ]] &&
    root_common=$(git_common_directory "$workspace_root"); then
    root_canonical_state=$root_common/.agentic-bun-devcontainer-prefix
  fi
else
  if ! repo_root_reported=$(git -C "$workspace_root" rev-parse --show-toplevel 2>/dev/null); then
    die "workspace root is not a Git repository: $workspace_root"
  fi
  if ! repo_root=$(canonical_directory "$repo_root_reported"); then
    die "unable to resolve Git repository root: $repo_root_reported"
  fi

  case "$devcontainer_dir/" in
    "$repo_root"/*) ;;
    *) die "initializer is not inside the repository $repo_root: $devcontainer_dir" ;;
  esac

  if ! git_common_dir_reported=$(git -C "$workspace_root" rev-parse --git-common-dir 2>/dev/null); then
    die "unable to resolve Git common directory: $workspace_root"
  fi
  if [[ "$git_common_dir_reported" == /* ]]; then
    git_common_dir_candidate=$git_common_dir_reported
  else
    git_common_dir_candidate=$workspace_root/$git_common_dir_reported
  fi
  if ! git_common_dir=$(canonical_directory "$git_common_dir_candidate"); then
    die "unable to resolve Git common directory: $git_common_dir_candidate"
  fi

  if ! project_root_reported=$(git -C "$workspace_root" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p'); then
    die "unable to resolve Git repository root: $workspace_root"
  fi
  if [[ -z "$project_root_reported" ]]; then
    die "unable to resolve Git repository root: $workspace_root"
  fi
  if ! project_root=$(canonical_directory "$project_root_reported"); then
    die "unable to resolve Git repository root: $project_root_reported"
  fi
  identity_source=$git_common_dir
fi

repo_basename=${project_root##*/}
lowercase_basename=$(printf '%s' "$repo_basename" | tr '[:upper:]' '[:lower:]')
project_slug=$(printf '%s' "$lowercase_basename" | sed \
  -e 's/[^a-z0-9][^a-z0-9]*/-/g' \
  -e 's/^-*//' \
  -e 's/-*$//')
if [[ -z "$project_slug" ]]; then
  project_slug=project
fi
project_slug=${project_slug:0:40}

if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  die 'neither sha256sum nor shasum is available to derive the project identity'
fi
if ! project_id=$(short_hash "$identity_source"); then
  die 'unable to hash the canonical project identity'
fi
computed_prefix=$project_slug-$project_id

prefix_pattern='[a-z0-9][a-z0-9-]*-[0-9a-f]{8}'

# read_valid_prefix <path> [<key>...]
# Sets READ_PREFIX when <path> holds a valid PROJECT_STATE_PREFIX line followed
# by exactly one line per <key>, in that order, every line newline-terminated.
read_valid_prefix() {
  local path=$1
  shift
  local line='' first_line='' keys='' expected_keys='' line_count=0 newline_count key
  READ_PREFIX=

  if [[ ! -e "$path" && ! -L "$path" ]]; then
    return 0
  fi
  if [[ ! -f "$path" || ! -r "$path" ]]; then
    die "existing $path is not a readable regular file"
  fi

  for key in "$@"; do
    expected_keys="$expected_keys $key"
  done

  while IFS= read -r line || [[ -n "$line" ]]; do
    line_count=$((line_count + 1))
    if (( line_count == 1 )); then
      first_line=$line
    else
      keys="$keys ${line%%=*}"
    fi
  done < "$path"
  newline_count=$(wc -l < "$path")
  if (( line_count == $# + 1 && newline_count == $# + 1 )) &&
    [[ "$keys" == "$expected_keys" ]] &&
    [[ "$first_line" =~ ^PROJECT_STATE_PREFIX=$prefix_pattern$ ]]; then
    READ_PREFIX=${first_line#PROJECT_STATE_PREFIX=}
  fi
}

# read_agent_state_scope <devcontainer.env>: sets AGENT_STATE_SCOPE_VALUE.
read_agent_state_scope() {
  local path=$1 line value=

  if [[ -f "$path" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      case "$line" in
        AGENT_STATE_SCOPE=*) value=${line#AGENT_STATE_SCOPE=} ;;
      esac
    done < "$path"
  fi
  case "$value" in
    ''|shared) AGENT_STATE_SCOPE_VALUE=shared ;;
    project) AGENT_STATE_SCOPE_VALUE=project ;;
    *) die "invalid AGENT_STATE_SCOPE '$value' in $path (valid: shared, project)" ;;
  esac
}

write_file() {
  local destination=$1 contents=$2 temporary

  if ! temporary=$(mktemp "${destination}.tmp.XXXXXX"); then
    die "unable to create temporary state file for $destination"
  fi
  if ! printf '%s' "$contents" > "$temporary"; then
    rm -f -- "$temporary"
    die "unable to write state file $destination"
  fi
  if ! mv -f -- "$temporary" "$destination"; then
    rm -f -- "$temporary"
    die "unable to install state file $destination"
  fi
}
# configure_git_identity <root> [<name>]: fills missing repository user.name and
# user.email from the effective host config. <name> labels warnings.
configure_git_identity() {
  local root=$1 repository=${2-} key value status worktree_value local_value label example
  local worktree_config=false write_scope=--local

  if git -C "$root" config --bool --get extensions.worktreeConfig; then
    worktree_config=true
  else
    status=$?
    if (( status != 1 )); then
      die "unable to read repository Git extensions.worktreeConfig"
    fi
  fi
  if [[ "$worktree_config" == true ]]; then
    write_scope=--worktree
  fi

  for key in user.name user.email; do
    if value=$(git -C "$root" config --includes --get "$key"); then
      :
    else
      status=$?
      if (( status != 1 )); then
        die "unable to read host Git $key"
      fi
      value=
    fi

    if [[ -z "$value" ]]; then
      if [[ "$key" == user.name ]]; then
        label=user.name
        example="'Your Name'"
      else
        label=user.email
        example="'you@example.com'"
      fi
      printf "initialize.sh: warning: host Git %s is unset or empty%s; configure it with: git config --global %s %s\n" \
        "$label" "${repository:+ for $repository}" "$label" "$example" >&2
      continue
    fi

    if [[ "$worktree_config" == true ]]; then
      if worktree_value=$(git -C "$root" config --worktree --no-includes --get "$key"); then
        if [[ -n "$worktree_value" ]]; then
          continue
        fi
      else
        status=$?
        if (( status != 1 )); then
          die "unable to read repository Git $key"
        fi
      fi
    fi

    if local_value=$(git -C "$root" config --local --no-includes --get "$key"); then
      if [[ -n "$local_value" ]]; then
        continue
      fi
    else
      status=$?
      if (( status != 1 )); then
        die "unable to read repository Git $key"
      fi
    fi


    if ! git -C "$root" config "$write_scope" "$key" "$value"; then
      die "unable to configure repository Git $key"
    fi
  done
}


state_env=$devcontainer_dir/.env
if [[ "$attach_mode" == workspace ]]; then
  canonical_state=$root_canonical_state
else
  canonical_state=$git_common_dir/.agentic-bun-devcontainer-prefix
fi
canonical_prefix=
if [[ -n "$canonical_state" ]]; then
  read_valid_prefix "$canonical_state"
  canonical_prefix=$READ_PREFIX
fi
read_valid_prefix "$state_env" COMPOSE_INSTANCE AGENT_STATE_PREFIX WORKSPACE_NAME HOST_PULSE_DIR
if [[ -z "$READ_PREFIX" ]]; then
  # Legacy state may contain the obsolete HOST_PULSE_DIR field.
  read_valid_prefix "$state_env" COMPOSE_INSTANCE AGENT_STATE_PREFIX WORKSPACE_NAME
fi
worktree_prefix=$READ_PREFIX

if [[ "$attach_mode" == workspace ]]; then
  # The workspace's own .env wins; a wrapper repository's recorded prefix is
  # only a fallback, and is never written: the workspace does not own it.
  if [[ -n "$worktree_prefix" ]]; then
    SELECTED_PREFIX=$worktree_prefix
  elif [[ -n "$canonical_prefix" ]]; then
    SELECTED_PREFIX=$canonical_prefix
  else
    SELECTED_PREFIX=$computed_prefix
  fi
else
  if [[ -n "$canonical_prefix" && -n "$worktree_prefix" && "$canonical_prefix" != "$worktree_prefix" ]]; then
    die "conflicting PROJECT_STATE_PREFIX values in $canonical_state and $state_env"
  fi

  if [[ -n "$canonical_prefix" ]]; then
    SELECTED_PREFIX=$canonical_prefix
  elif [[ -n "$worktree_prefix" ]]; then
    SELECTED_PREFIX=$worktree_prefix
  else
    SELECTED_PREFIX=$computed_prefix
  fi

  if [[ "$canonical_prefix" != "$SELECTED_PREFIX" ]]; then
    write_file "$canonical_state" "PROJECT_STATE_PREFIX=$SELECTED_PREFIX"$'\n'
  fi
fi

devcontainer_env=$devcontainer_dir/devcontainer.env
if [[ ! -e "$devcontainer_env" && ! -L "$devcontainer_env" ]]; then
  if ! (umask 077; set -o noclobber; : > "$devcontainer_env") 2>/dev/null; then
    if [[ ! -e "$devcontainer_env" && ! -L "$devcontainer_env" ]]; then
      die "unable to create $devcontainer_env"
    fi
  fi
fi

read_agent_state_scope "$devcontainer_env"
if [[ "$AGENT_STATE_SCOPE_VALUE" == project ]]; then
  agent_state_prefix=$SELECTED_PREFIX
else
  agent_state_prefix=project-adhd-shared
fi

if ! worktree_id=$(short_hash "$workspace_root"); then
  die 'unable to hash the canonical worktree root'
fi

write_file "$state_env" "PROJECT_STATE_PREFIX=$SELECTED_PREFIX
COMPOSE_INSTANCE=$SELECTED_PREFIX-$worktree_id
AGENT_STATE_PREFIX=$agent_state_prefix
WORKSPACE_NAME=$workspace_name
"

# The Dev Containers tooling may take the Compose project name from
# COMPOSE_PROJECT_NAME before this configuration's own `name:`.
compose_name_source=''
if [[ -n "${COMPOSE_PROJECT_NAME-}" ]]; then
  compose_name_source='in the environment'
elif [[ -f "$workspace_root/.env" && -r "$workspace_root/.env" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      COMPOSE_PROJECT_NAME=*)
        compose_name_source="in $workspace_root/.env"
        break
        ;;
    esac
  done < "$workspace_root/.env"
fi
if [[ -n "$compose_name_source" ]]; then
  printf "initialize.sh: warning: COMPOSE_PROJECT_NAME is set (%s); the Dev Containers extension may use it instead of this worktree's own Compose project name\n" \
    "$compose_name_source" >&2
fi
if [[ "$attach_mode" == workspace ]]; then
  # Each immediate child repository on its own: no recursion, no symlinks.
  # Same rules as has_child_repositories in libexec/adhd/common.sh.
  for child in "$workspace_root"/* "$workspace_root"/.[!.]*; do
    case "${child##*/}" in
      .devcontainer|.git) continue ;;
    esac
    [[ -d "$child" && ! -L "$child" && -e "$child/.git" ]] || continue
    if ! (configure_git_identity "$child" "${child##*/}"); then
      printf 'initialize.sh: warning: skipped Git identity for %s\n' "${child##*/}" >&2
    fi
  done
else
  configure_git_identity "$workspace_root"
fi
