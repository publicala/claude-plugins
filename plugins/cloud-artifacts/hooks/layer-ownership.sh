# shellcheck shell=sh

is_layer_wrapper() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  wrapper_marker=$(sed -n '2{p;q;}' "$1")

  case "$wrapper_marker" in
    '# cloud-layers: env-layer-'*)
      case "${wrapper_marker#'# cloud-layers: env-layer-'}" in
        '' | -* | *[!a-z0-9-]*) return 1 ;;
      esac
      return 0
      ;;
  esac

  return 1
}
