#!/bin/bash

# Skills Migration Script
# Usage:
#   ./migrate.sh import   - Install prompts, GitHub/local skills, and local skill dependencies;
#                           also uninstall skills removed or commented out in skills.txt
#   ./migrate.sh update   - Update GitHub skill repos in ~/.agents/git-skills
#   ./migrate.sh export   - Scan ~/.agents/me-skills + ~/.agents/git-skills and update skills/skills.txt
#
# Configuration:
#   skills.txt - List of skills with format:
#     skill-name|git-repo-url|repo-path(optional)
#     skill-name|local|repo-path
#   - repo-path is relative to the repo root (for monorepos)
#   - Leave repo-path empty for single-skill repos

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_FILE="$SCRIPT_DIR/skills.txt"
ME_SKILLS_DIR="$HOME/.agents/me-skills"
GIT_CLONE_BASE_DIR="$HOME/.agents/git-skills"
PI_KIT_PROMPTS_DIR="$SCRIPT_DIR/../prompts"
PI_PROMPTS_DIR="$HOME/.pi/agent/prompts"
PI_SKILLS_DIR="$HOME/.pi/agent/skills"

# Tracks what the current import run references, so cleanup_removed_skills
# knows which installed artifacts are still wanted.
referenced_repos=()
referenced_local_names=()
referenced_skill_names=()

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

usage() {
    echo "Usage: $0 {import|export|update}"
    echo ""
    echo "Commands:"
    echo "  import   Install prompts, skills, and local skill dependencies"
    echo "           Also uninstall skills removed or commented out in skills.txt"
    echo "  update   Update GitHub skill repos in ~/.agents/git-skills"
    echo "  export   Scan ~/.agents/me-skills + ~/.agents/git-skills and update skills/skills.txt"
    echo ""
    echo "Configuration:"
    echo "  Put Pi prompt templates in ../prompts/*.md; import copies them to ~/.pi/agent/prompts"
    echo "  Edit skills.txt to manage skill list"
    echo "  Format:"
    echo "    skill-name|git-repo-url|repo-path(optional)"
    echo "    skill-name|local|repo-path"
    exit 1
}

# Read skills from config file
read_skills() {
    if [ ! -f "$SKILLS_FILE" ]; then
        log_error "Skills file not found: $SKILLS_FILE"
        exit 1
    fi

    # Read non-empty, non-comment lines
    rg -v '^#' "$SKILLS_FILE" | rg -v '^$' | while IFS='|' read -r skill_name repo_url repo_path; do
        if [ -n "$skill_name" ]; then
            echo "$skill_name|$repo_url|$repo_path"
        fi
    done
}

# Ensure git clone base directory exists
ensure_git_clone_dir() {
    mkdir -p "$GIT_CLONE_BASE_DIR"
}

# Trim leading/trailing slashes from repo path
sanitize_repo_path() {
    local path="$1"
    path="${path#/}"
    path="${path%/}"
    echo "$path"
}

# Normalize a repo URL for comparison (strip trailing slash and .git suffix)
normalize_repo_url() {
    local url="$1"
    url="${url%/}"
    url="${url%.git}"
    echo "$url"
}

# Bash 3.2 compatibility: associative arrays are not supported.
array_contains() {
    local needle="$1"
    shift
    local item
    for item in "$@"; do
        if [ "$item" = "$needle" ]; then
            return 0
        fi
    done
    return 1
}

# Only handle GitHub repos for import/export
is_github_repo() {
    local repo_url="$1"
    [[ "$repo_url" == *"github.com"* ]]
}

# Resolve default branch
checkout_default_branch() {
    if git rev-parse --verify main >/dev/null 2>&1; then
        git checkout main >/dev/null 2>&1 || true
    elif git rev-parse --verify master >/dev/null 2>&1; then
        git checkout master >/dev/null 2>&1 || true
    else
        git checkout $(git symbolic-ref refs/remotes/origin/HEAD | sed 's@^refs/remotes/origin/@@') >/dev/null 2>&1 || true
    fi
}

# Ensure repo is cloned (supports accumulating sparse checkout paths).
ensure_repo_cloned() {
    local repo_url="$1"
    local repo_path="$2"

    local repo_name
    repo_name=$(basename "$repo_url" .git)
    local clone_base="$GIT_CLONE_BASE_DIR/$repo_name"

    if [ -d "$clone_base/.git" ]; then
        log_info "Updating repo: $repo_name" >&2
        (cd "$clone_base" && git fetch --all -q >/dev/null 2>&1) || log_warn "Failed to fetch updates: $repo_name" >&2
    else
        if [ -n "$repo_path" ]; then
            log_info "Cloning repo (sparse checkout): $repo_name" >&2
            git clone --no-checkout "$repo_url" "$clone_base" >/dev/null 2>&1 || return 1
        else
            log_info "Cloning repo: $repo_name" >&2
            git clone "$repo_url" "$clone_base" >/dev/null 2>&1 || return 1
        fi
    fi

    if [ -n "$repo_path" ]; then
        (
            cd "$clone_base"
            git sparse-checkout init --cone >/dev/null 2>&1 || true

            local sparse_paths=()
            while IFS= read -r path; do
                if [ -n "$path" ]; then
                    sparse_paths+=("$path")
                fi
            done < <(git sparse-checkout list 2>/dev/null || true)

            if ! array_contains "$repo_path" "${sparse_paths[@]}"; then
                sparse_paths+=("$repo_path")
            fi

            git sparse-checkout set "${sparse_paths[@]}" >/dev/null 2>&1 || true
            checkout_default_branch
        )
    else
        if [ "$(cd "$clone_base" && git config --bool core.sparseCheckout 2>/dev/null)" = "true" ]; then
            (cd "$clone_base" && git sparse-checkout disable >/dev/null 2>&1 || true)
        fi
        (cd "$clone_base" && checkout_default_branch)
    fi

    echo "$clone_base"
}

resolve_path() {
    local path="$1"
    if command -v realpath >/dev/null 2>&1; then
        realpath "$path"
    else
        python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$path"
    fi
}

relative_path() {
    local path
    local root
    path=$(resolve_path "$1")
    root=$(resolve_path "$2")

    if [ "$path" = "$root" ]; then
        echo "."
    else
        echo "${path#"$root"/}"
    fi
}

extract_skill_name() {
    local skill_dir="$1"
    local skill_file="$skill_dir/SKILL.md"

    if [ ! -f "$skill_file" ]; then
        return 1
    fi

    local name
    name=$(awk '
        BEGIN { in_frontmatter = 0 }
        /^---[[:space:]]*$/ {
            if (in_frontmatter == 0) { in_frontmatter = 1; next }
            else { exit }
        }
        in_frontmatter == 1 && $0 ~ /^[[:space:]]*name:[[:space:]]*/ {
            sub(/^[[:space:]]*name:[[:space:]]*/, "", $0)
            sub(/[[:space:]]*$/, "", $0)
            print $0
            exit
        }
    ' "$skill_file" | tr -d '\r')

    if [ -n "$name" ]; then
        echo "$name"
        return 0
    fi

    return 1
}

is_path_within_root() {
    local path="$1"
    local root="$2"

    case "$path" in
        "$root"|"$root"/*)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

install_pi_kit_prompts() {
    if [ ! -d "$PI_KIT_PROMPTS_DIR" ]; then
        return 0
    fi

    local prompt_files=("$PI_KIT_PROMPTS_DIR"/*.md)
    if [ ! -e "${prompt_files[0]}" ]; then
        return 0
    fi

    mkdir -p "$PI_PROMPTS_DIR"

    local prompt_file
    for prompt_file in "${prompt_files[@]}"; do
        local prompt_name
        local target_path
        prompt_name=$(basename "$prompt_file")
        target_path="$PI_PROMPTS_DIR/$prompt_name"

        if [ -e "$target_path" ] || [ -L "$target_path" ]; then
            log_warn "Overwriting prompt: $prompt_name from pi-kit"
        else
            log_info "Installing prompt: $prompt_name from pi-kit"
        fi

        cp "$prompt_file" "$target_path"
    done
}

install_local_skill_dependencies() {
    local skill_dir="$1"
    local skill_name="$2"

    if [ "${SKIP_SKILL_DEP_INSTALL:-}" = "1" ]; then
        return 0
    fi

    if [ ! -f "$skill_dir/package.json" ]; then
        return 0
    fi

    if ! command -v bun >/dev/null 2>&1; then
        log_warn "Skipping dependencies for $skill_name: bun is not on PATH"
        return 0
    fi

    log_info "Installing dependencies for local skill: $skill_name"
    if (cd "$skill_dir" && bun install --silent); then
        log_info "Dependencies ready for local skill: $skill_name"
    else
        log_warn "Failed to install dependencies for local skill: $skill_name"
    fi
}

link_user_skill() {
    local skill_name="$1"
    local skill_source="$2"
    local user_link="$PI_SKILLS_DIR/$skill_name"

    mkdir -p "$PI_SKILLS_DIR"
    if [ -L "$user_link" ]; then
        local current_target
        current_target=$(resolve_path "$user_link" 2>/dev/null || true)
        if [ -n "$current_target" ] && [ "$current_target" = "$(resolve_path "$skill_source")" ]; then
            return 0
        fi
        rm "$user_link"
        ln -s "$skill_source" "$user_link"
        log_info "Updated user skill: $skill_name -> $skill_source"
        return 0
    fi
    if [ -e "$user_link" ]; then
        log_warn "Skipping existing user skill: $skill_name"
        return 0
    fi

    ln -s "$skill_source" "$user_link"
    log_info "Linked user skill: $skill_name -> $skill_source"
}

# Import skills: clone GitHub repos, symlink local skills into me-skills,
# and expose every installed skill in the user skills directory.
import_skills() {
    local import_message
    import_message="Importing prompts to $PI_PROMPTS_DIR, GitHub skills to $GIT_CLONE_BASE_DIR"
    import_message="$import_message, local skills to $ME_SKILLS_DIR, and user skills to $PI_SKILLS_DIR..."
    log_info "$import_message"

    ensure_git_clone_dir
    mkdir -p "$ME_SKILLS_DIR"
    mkdir -p "$PI_SKILLS_DIR"
    install_pi_kit_prompts

    local skipped=()
    local local_repo_root
    local_repo_root=$(resolve_path "$SCRIPT_DIR/..")

    referenced_repos=()
    referenced_local_names=()
    referenced_skill_names=()

    while IFS='|' read -r skill_name repo_url repo_path; do
        if [ -z "$skill_name" ]; then
            continue
        fi

        repo_path=$(sanitize_repo_path "$repo_path")

        if [ "$repo_url" = "local" ] || { [ -z "$repo_url" ] && [ -n "$repo_path" ]; }; then
            referenced_local_names+=("$skill_name")

            if [ -z "$repo_path" ]; then
                log_warn "Skipping local skill with empty path: $skill_name"
                continue
            fi

            local local_skill_dir="$local_repo_root/$repo_path"
            if [ ! -d "$local_skill_dir" ]; then
                log_error "Local skill path not found: $local_skill_dir"
                continue
            fi

            local resolved_name
            if ! resolved_name=$(extract_skill_name "$local_skill_dir"); then
                resolved_name=$(basename "$local_skill_dir")
                log_warn "Missing SKILL.md name for local skill: $local_skill_dir (using $resolved_name)"
            fi

            if [ "$skill_name" != "$resolved_name" ]; then
                log_warn "Local skill name mismatch ($skill_name vs $resolved_name), using $resolved_name"
            fi
            referenced_local_names+=("$resolved_name")
            referenced_skill_names+=("$resolved_name")

            install_local_skill_dependencies "$local_skill_dir" "$resolved_name"
            link_user_skill "$resolved_name" "$local_skill_dir"

            local skill_symlink_path="$ME_SKILLS_DIR/$resolved_name"
            if [ -e "$skill_symlink_path" ] || [ -L "$skill_symlink_path" ]; then
                log_warn "Skipping existing local skill: $resolved_name"
                skipped+=("$resolved_name")
                continue
            fi

            ln -s "$local_skill_dir" "$skill_symlink_path"
            log_info "Created local symlink: $resolved_name -> $local_skill_dir"
            continue
        fi

        if [ -n "$repo_url" ]; then
            if ! is_github_repo "$repo_url"; then
                log_warn "Skipping non-GitHub repo: $skill_name"
                continue
            fi
            referenced_repos+=("$(normalize_repo_url "$repo_url")")

            local clone_base
            clone_base=$(ensure_repo_cloned "$repo_url" "$repo_path") || {
                log_error "Failed to clone: $skill_name"
                continue
            }

            local skill_source="$clone_base"
            if [ -n "$repo_path" ]; then
                skill_source="$clone_base/$repo_path"
            fi

            if [ ! -d "$skill_source" ]; then
                log_error "Skill path not found: $skill_source"
                continue
            fi

            local resolved_name
            if ! resolved_name=$(extract_skill_name "$skill_source"); then
                resolved_name="$skill_name"
            fi
            referenced_skill_names+=("$resolved_name")
            link_user_skill "$resolved_name" "$skill_source"

            log_info "GitHub skill available from library: $skill_source"
        else
            log_warn "No git repo specified for: $skill_name"
        fi
    done < <(read_skills)

    if [ "${#skipped[@]}" -gt 0 ]; then
        log_warn "Skipped existing local skills: ${skipped[*]}"
    fi

    cleanup_removed_skills

    log_info "Import completed!"
}

# Uninstall skills that are no longer listed in skills.txt:
#   - git-skills repos whose origin URL is no longer referenced
#   - me-skills symlinks for local skills that are no longer referenced
#   - user skills symlinks for declared skills that are no longer referenced
#
# Safety: only artifacts whose entry is (or was) declared in skills.txt are
# removed. Anything never declared (e.g. manually cloned repos or personal
# me-skills links) is kept and flagged for manual review.
cleanup_removed_skills() {
    local declared_urls=()
    local declared_names=()
    local local_repo_root
    local_repo_root=$(resolve_path "$SCRIPT_DIR/..")

    # Collect every entry-like line, including commented-out ones.
    while IFS='|' read -r name url path; do
        if [ -n "$name" ] && [[ "$name" != *[[:space:]]* ]] && { [ -n "$url" ] || [ -n "$path" ]; }; then
            declared_names+=("$name")
            if is_github_repo "$url"; then
                declared_urls+=("$(normalize_repo_url "$url")")
            fi
        fi
    done < <(rg -v '^[[:space:]]*$' "$SKILLS_FILE" | sed 's/^[[:space:]]*#*[[:space:]]*//')

    # Remove git-skills repos that are no longer referenced.
    if [ -d "$GIT_CLONE_BASE_DIR" ]; then
        local repo_dir
        for repo_dir in "$GIT_CLONE_BASE_DIR"/*/; do
            [ -d "$repo_dir" ] || continue

            local repo_name
            repo_name=$(basename "$repo_dir")

            if [ ! -d "$repo_dir/.git" ]; then
                log_warn "Skipping non-git directory in git-skills (manual review): $repo_name"
                continue
            fi

            local origin
            if ! origin=$(git -C "$repo_dir" remote get-url origin 2>/dev/null); then
                log_warn "Skipping repo without origin in git-skills (manual review): $repo_name"
                continue
            fi
            origin=$(normalize_repo_url "$origin")

            if array_contains "$origin" "${referenced_repos[@]}"; then
                continue
            fi
            if ! array_contains "$origin" "${declared_urls[@]}"; then
                log_warn "Keeping git-skills repo $repo_name: never declared in skills.txt (remove manually if stale)"
                continue
            fi
            if ! find "$repo_dir" \( -name .git -o -name node_modules \) -prune -o -name SKILL.md -print 2>/dev/null | grep -q .; then
                log_warn "Keeping git-skills repo $repo_name: no SKILL.md found (manual review)"
                continue
            fi

            rm -rf "$repo_dir"
            log_info "Uninstalled skill repo: $repo_name (no longer in skills.txt)"
        done
    fi

    # Remove me-skills symlinks for local skills that are no longer referenced.
    if [ -d "$ME_SKILLS_DIR" ]; then
        local entry
        for entry in "$ME_SKILLS_DIR"/*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue

            local link_name
            link_name=$(basename "$entry")

            if [ ! -L "$entry" ]; then
                log_warn "Skipping non-symlink entry in me-skills (manual review): $link_name"
                continue
            fi
            if array_contains "$link_name" "${referenced_local_names[@]}"; then
                continue
            fi
            if ! array_contains "$link_name" "${declared_names[@]}"; then
                log_warn "Keeping me-skills link $link_name: not declared in skills.txt (remove manually if stale)"
                continue
            fi

            local link_target
            if ! link_target=$(resolve_path "$entry" 2>/dev/null); then
                rm "$entry"
                log_info "Uninstalled local skill: $link_name (broken link, no longer in skills.txt)"
                continue
            fi

            if is_path_within_root "$link_target" "$local_repo_root" || \
               is_path_within_root "$link_target" "$GIT_CLONE_BASE_DIR"; then
                rm "$entry"
                log_info "Uninstalled local skill: $link_name (no longer in skills.txt)"
            fi
        done
    fi

    # Remove user skills symlinks for declared skills that are no longer referenced.
    if [ -d "$PI_SKILLS_DIR" ]; then
        local user_entry
        for user_entry in "$PI_SKILLS_DIR"/*; do
            [ -e "$user_entry" ] || [ -L "$user_entry" ] || continue
            [ -L "$user_entry" ] || continue

            local user_link_name
            user_link_name=$(basename "$user_entry")

            if array_contains "$user_link_name" "${referenced_skill_names[@]}"; then
                continue
            fi

            local user_link_target
            user_link_target=$(resolve_path "$user_entry" 2>/dev/null || true)
            if [ -n "$user_link_target" ] && \
               ! is_path_within_root "$user_link_target" "$local_repo_root" && \
               ! is_path_within_root "$user_link_target" "$GIT_CLONE_BASE_DIR" && \
               ! is_path_within_root "$user_link_target" "$ME_SKILLS_DIR"; then
                continue
            fi

            if ! array_contains "$user_link_name" "${declared_names[@]}"; then
                log_warn "Keeping user skill link $user_link_name: not declared in skills.txt (remove manually if stale)"
                continue
            fi

            rm "$user_entry"
            if [ -n "$user_link_target" ]; then
                log_info "Uninstalled user skill: $user_link_name (no longer in skills.txt)"
            else
                log_info "Uninstalled user skill: $user_link_name (broken link, no longer in skills.txt)"
            fi
        done
    fi
}

# Update skills: pull latest changes for cloned repos
update_skills() {
    log_info "Updating GitHub skill repos in $GIT_CLONE_BASE_DIR..."
    ensure_git_clone_dir

    local updated_repos=()
    local missing=()

    while IFS='|' read -r skill_name repo_url repo_path; do
        if [ -z "$skill_name" ]; then
            continue
        fi

        if [ "$repo_url" = "local" ] || { [ -z "$repo_url" ] && [ -n "$repo_path" ]; }; then
            continue
        fi

        if [ -z "$repo_url" ]; then
            log_warn "No git repo specified for: $skill_name"
            continue
        fi

        if ! is_github_repo "$repo_url"; then
            log_warn "Skipping non-GitHub repo: $skill_name"
            continue
        fi

        local repo_name
        repo_name=$(basename "$repo_url" .git)

        if array_contains "$repo_name" "${updated_repos[@]}"; then
            continue
        fi
        updated_repos+=("$repo_name")

        local clone_base="$GIT_CLONE_BASE_DIR/$repo_name"
        if [ ! -d "$clone_base/.git" ]; then
            log_warn "Repo not found in git-skills (run import first): $repo_name"
            missing+=("$repo_name")
            continue
        fi

        if (cd "$clone_base" && git fetch --all -q); then
            if (cd "$clone_base" && git pull --ff-only -q); then
                log_info "Updated repo: $repo_name"
            else
                log_warn "Failed to pull updates: $repo_name"
            fi
        else
            log_warn "Failed to fetch updates: $repo_name"
        fi
    done < <(read_skills)

    if [ "${#missing[@]}" -gt 0 ]; then
        log_warn "Missing repos (run import first): ${missing[*]}"
    fi

    log_info "Update completed!"
}

# Export skills: scan me-skills + git-skills and update skills.txt.
export_skills() {
    log_info "Exporting skills from $ME_SKILLS_DIR and $GIT_CLONE_BASE_DIR to $SKILLS_FILE..."

    local entries=()
    local local_repo_root
    local_repo_root=$(resolve_path "$SCRIPT_DIR/..")

    add_export_entry() {
        local entry="$1"
        if ! array_contains "$entry" "${entries[@]}"; then
            entries+=("$entry")
        fi
    }

    if [ -d "$ME_SKILLS_DIR" ]; then
        while IFS= read -r -d '' entry; do
            local skill_name
            local target_path
            local repo_path
            local resolved_target

            skill_name=$(basename "$entry")

            if [ "$skill_name" = "skills.txt" ] || [ "$skill_name" = "migrate.sh" ]; then
                continue
            fi

            if [ -L "$entry" ]; then
                target_path=$(resolve_path "$entry")
            else
                target_path="$entry"
            fi

            if [ ! -d "$target_path" ]; then
                log_warn "Skipping non-directory personal skill: $skill_name"
                continue
            fi

            resolved_target=$(resolve_path "$target_path")

            if ! is_path_within_root "$resolved_target" "$local_repo_root"; then
                log_warn "Skipping personal skill outside this repo: $skill_name"
                continue
            fi

            local local_name
            if ! local_name=$(extract_skill_name "$resolved_target"); then
                local_name=$(basename "$resolved_target")
                log_warn "Missing SKILL.md name for local skill: $resolved_target (using $local_name)"
            fi

            repo_path=$(relative_path "$resolved_target" "$local_repo_root")
            repo_path=$(sanitize_repo_path "$repo_path")
            add_export_entry "$local_name|local|$repo_path"
        done < <(find "$ME_SKILLS_DIR" -mindepth 1 -maxdepth 1 -print0)
    else
        log_warn "Personal skills directory not found: $ME_SKILLS_DIR"
    fi

    if [ -d "$GIT_CLONE_BASE_DIR" ]; then
        while IFS= read -r -d '' skill_file; do
            local skill_dir
            local skill_name
            local git_repo_root
            local repo_url
            local repo_path
            local resolved_target

            skill_dir=$(dirname "$skill_file")
            resolved_target=$(resolve_path "$skill_dir")

            if ! skill_name=$(extract_skill_name "$resolved_target"); then
                skill_name=$(basename "$resolved_target")
                log_warn "Missing SKILL.md name for GitHub skill: $resolved_target (using $skill_name)"
            fi

            git_repo_root=$(git -C "$resolved_target" rev-parse --show-toplevel 2>/dev/null) || {
                log_warn "Skipping non-git skill: $skill_name"
                continue
            }

            repo_url=$(git -C "$git_repo_root" remote get-url origin 2>/dev/null) || {
                log_warn "Skipping git repo without origin: $skill_name"
                continue
            }

            if ! is_github_repo "$repo_url"; then
                log_warn "Skipping non-GitHub repo: $skill_name"
                continue
            fi

            repo_path=""
            if [ "$(resolve_path "$git_repo_root")" != "$resolved_target" ]; then
                repo_path=$(relative_path "$resolved_target" "$git_repo_root")
                repo_path=$(sanitize_repo_path "$repo_path")
            fi

            add_export_entry "$skill_name|$repo_url|$repo_path"
        done < <(find "$GIT_CLONE_BASE_DIR" \( -name .git -o -name node_modules \) -prune -o -name SKILL.md -print0)
    else
        log_warn "Git skill directory not found: $GIT_CLONE_BASE_DIR"
    fi

    {
        cat <<'EOF'
# Skills Configuration
# Format: skill-name|git-repo-url|repo-path(optional)
#   - repo-path is relative to the repo root (for monorepos)
#   - Leave repo-path empty for single-skill repos
#   - Local skills use: skill-name|local|repo-path (repo-path relative to this repo root)
#
# Example:
#   dispatching-parallel-agents|https://github.com/obra/superpowers.git|skills/dispatching-parallel-agents
#   boundaries-refactor|local|skills/boundaries-refactor
#   x-tweet-fetcher|https://github.com/user/x-tweet-fetcher.git|
# Removing or commenting out an entry, then re-running import, uninstalls it
EOF
        for entry in "${entries[@]}"; do
            echo "$entry"
        done
    } > "$SKILLS_FILE"

    log_info "Export completed! Wrote ${#entries[@]} skills."
}

# Main
case "${1:-}" in
    import)
        import_skills
        ;;
    update)
        update_skills
        ;;
    export)
        export_skills
        ;;
    *)
        usage
        ;;
esac
