/**
 * Provider identity: one name, two spellings.
 *
 * OpenRouter uses a machine slug for provider configuration (`ambient`,
 * `sail-research`, `antdigital`) and a human display name everywhere else
 * (`Ambient`, `Sail Research`, `Ant Digital`). A preset stores SLUGS in
 * provider.order while endpoints report DISPLAY NAMES in provider_name, so any
 * code that compares the two directly silently matches nothing.
 *
 * That is not hypothetical: an auto-switch wrote display names into a preset and
 * the mechanism went blind afterwards, because not one name in the order matched
 * a provider in the price list. The switch still reported "already cheapest" -
 * it could no longer see any provider at all.
 *
 * Everything here is built from a single normalisation rule, so a comparison can
 * never depend on which spelling a caller happened to pass.
 */

/**
 * Normalise a provider identifier to a comparison key.
 *
 * Lowercase, strip everything that is not a letter or digit. This collapses
 * `Sail Research`, `sail-research` and `sail_research` onto `sailresearch`.
 *
 * Matching on the punctuation-free form rather than on the exact slug is
 * deliberate: the display name is not always a reversible transformation of the
 * slug (`antdigital` displays as `Ant Digital`, with a space that the slug does
 * not have), and a rule that only worked in one direction would match half the
 * providers and fail quietly on the rest.
 *
 * @param {unknown} value - a slug or a display name.
 * @returns {string|null} the comparison key, or null when nothing is usable.
 */
export function providerKey(value) {
  if (typeof value !== 'string') return null
  const key = value.toLowerCase().replace(/[^a-z0-9]/g, '')
  return key === '' ? null : key
}

/**
 * Build a lookup from the /providers response.
 *
 * Returns an object that can turn any spelling into the canonical slug or the
 * canonical display name. Both directions come from the same table, so they can
 * never disagree.
 *
 * @param {object[]} providers - raw rows from GET /providers.
 * @returns {{ toSlug: (value: unknown) => string|null,
 *   toName: (value: unknown) => string|null,
 *   slugOf: Map<string, string>, nameOf: Map<string, string> }}
 */
export function buildProviderIndex(providers) {
  const slugOf = new Map()
  const nameOf = new Map()

  for (const provider of providers ?? []) {
    const slug = typeof provider?.slug === 'string' ? provider.slug.trim() : ''
    if (slug === '') continue
    const name = typeof provider?.name === 'string' && provider.name.trim() !== ''
      ? provider.name.trim()
      : slug

    // The slug wins when both spellings collapse onto the same key: it is the
    // value a preset actually accepts, so it is the safer default.
    for (const candidate of [slug, name]) {
      const key = providerKey(candidate)
      if (key === null) continue
      if (!slugOf.has(key)) slugOf.set(key, slug)
      if (!nameOf.has(key)) nameOf.set(key, name)
    }
  }

  return {
    slugOf,
    nameOf,
    // Falls back to the input unchanged when the provider is not in the table: an
    // unknown provider is still a usable identifier, and dropping it would hide a
    // real endpoint rather than merely an unlabelled one.
    toSlug(value) {
      const key = providerKey(value)
      if (key === null) return null
      return slugOf.get(key) ?? String(value).trim()
    },
    toName(value) {
      const key = providerKey(value)
      if (key === null) return null
      return nameOf.get(key) ?? String(value).trim()
    },
  }
}

/**
 * Reduce a provider order to the form OpenRouter accepts in a preset.
 *
 * Every entry becomes a slug, duplicates collapse, and an unknown entry is kept
 * as-is rather than dropped: a preset that silently loses a fallback provider is
 * worse than one that carries an unexpected identifier.
 *
 * @param {unknown[]} order - display names or slugs, in routing order.
 * @param {{ toSlug: (value: unknown) => string|null }} index - from buildProviderIndex.
 * @returns {string[]} slugs, order preserved, no duplicates.
 */
export function toSlugOrder(order, index) {
  const result = []
  const seen = new Set()
  for (const entry of order ?? []) {
    const slug = index && typeof index.toSlug === 'function'
      ? index.toSlug(entry)
      : (typeof entry === 'string' ? entry : null)
    if (slug === null) continue
    const key = providerKey(slug)
    if (key === null || seen.has(key)) continue
    seen.add(key)
    result.push(slug)
  }
  return result
}

/**
 * Reduce a provider order to display names, for showing to a person.
 *
 * @param {unknown[]} order - slugs or display names.
 * @param {{ toName: (value: unknown) => string|null }} index - from buildProviderIndex.
 * @returns {string[]} display names, order preserved, no duplicates.
 */
export function toNameOrder(order, index) {
  const result = []
  const seen = new Set()
  for (const entry of order ?? []) {
    const name = index && typeof index.toName === 'function'
      ? index.toName(entry)
      : (typeof entry === 'string' ? entry : null)
    if (name === null) continue
    const key = providerKey(name)
    if (key === null || seen.has(key)) continue
    seen.add(key)
    result.push(name)
  }
  return result
}
