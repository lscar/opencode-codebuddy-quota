import type { Site } from "../shared"
import type { TokenStore } from "./token-store"

/** Decide which site a `read` uses; an illegal or absent request defaults to cn. */
export function resolveSite(
  _store: Pick<TokenStore, "all">,
  requested: Site | undefined,
): Site {
  return requested === "cn" || requested === "intl" ? requested : "cn"
}
