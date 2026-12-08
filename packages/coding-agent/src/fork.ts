/**
 * The spare-cycles fork's build identity. `scripts/spare/build-release.ts` defines `PI_FORK` at compile time; upstream
 * builds leave it empty. A fork build never updates itself to a stock can1357 release: Homebrew updates it. See FORK.md.
 */
export const FORK: string = (process.env.PI_FORK ?? "").trim();

export const IS_FORK: boolean = FORK.length > 0;

/** The only thing that updates a fork install. */
export const FORK_TAP_FORMULA = "les-sherpas/tap/omp";
