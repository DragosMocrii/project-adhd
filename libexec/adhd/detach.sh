# shellcheck shell=bash
# adhd detach: remove an attached project-adhd runtime from a Git worktree.
# Host code: must stay bash 3.2-compatible with BSD or GNU userland.
# shellcheck disable=SC2154  # ADHD_* come from common.sh

detach_usage() {
  cat <<'EOF'
usage: adhd detach [dir]

Removes .devcontainer/project-adhd/ and its ignore rules from <dir> (default:
the current directory), a Git worktree root or a workspace root. Docker volumes
are kept. In a workspace nothing outside .devcontainer/project-adhd/ is
touched: child repositories and their files stay as they are.
EOF
}

# other_worktree_attached <root>: succeeds when another worktree of the same
# repository still holds an untracked attachment, which needs the shared
# exclude block.
other_worktree_attached() {
  local root=$1 line path

  while IFS= read -r line; do
    case "$line" in
      "worktree "*) path=${line#worktree } ;;
      *) continue ;;
    esac
    path=$(cd -P -- "$path" 2>/dev/null && pwd -P) || continue
    [[ "$path" == "$root" ]] && continue
    if [[ "$(marker_get "$path/$ADHD_RUNTIME_REL/.adhd" mode 2>/dev/null)" == untracked ]]; then
      return 0
    fi
  done < <(git -C "$root" worktree list --porcelain)
  return 1
}

cmd_detach() {
  local target=. root runtime marker mode prefix removed_hook=''

  while (( $# > 0 )); do
    case "$1" in
      -h|--help)
        detach_usage
        return 0
        ;;
      -*)
        die "unknown option: $1"
        ;;
      *)
        [[ "$target" == . ]] || die "unexpected argument: $1"
        target=$1
        shift
        ;;
    esac
  done

  root=$(require_attach_root "$target")
  runtime="$root/$ADHD_RUNTIME_REL"
  marker="$runtime/.adhd"
  refuse_symlinks "$root"
  if [[ ! -d "$runtime" ]]; then
    refuse_workspace_child "$root" detach
    die "nothing to detach: $ADHD_RUNTIME_REL does not exist in $root"
  fi
  [[ -f "$marker" ]] || die "$ADHD_RUNTIME_REL in $root was not created by adhd; refusing to remove it"
  mode=$(marker_get "$marker" mode) || die "unreadable marker: $marker"
  prefix=$(marker_get "$runtime/.env" PROJECT_STATE_PREFIX 2>/dev/null) || prefix=
  if [[ -f "$runtime/post-create.local.sh" ]]; then
    removed_hook=', post-create.local.sh'
  fi

  rm -rf -- "$runtime"
  rmdir "$root/.devcontainer" 2>/dev/null || true
  case "$mode" in
    untracked)
      if ! other_worktree_attached "$root"; then
        remove_block "$(git_common_dir "$root")/info/exclude"
      fi
      ;;
    tracked)
      remove_block "$root/.gitignore"
      ;;
    workspace)
      # Nothing outside the runtime folder belongs to adhd in a workspace.
      ;;
    *)
      die "unknown attach mode in marker: $mode"
      ;;
  esac

  note "Detached project-adhd from $root (removed $ADHD_RUNTIME_REL/, including devcontainer.env$removed_hook and any local edits)"
  if [[ -n "$prefix" ]]; then
    printf "Docker volumes were kept. List this repository's with: docker volume ls --filter name=%s\n" "$prefix"
  else
    printf 'Docker volumes were kept. List the shared ones with: docker volume ls --filter name=project-adhd-shared\n'
  fi
}
