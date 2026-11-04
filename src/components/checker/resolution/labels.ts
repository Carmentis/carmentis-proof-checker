/**
 * Turn a JSON key into a readable label: "maSuperVariable" -> "Ma Super Variable",
 * "given_name" -> "Given Name", "x509Chain" -> "X509 Chain". Array indexes and dotted identifiers
 * (OIDs such as "2.5.4.3") are left untouched.
 */
export function humanizeKey(key: string | number | null): string {
    if (key === null) return ''
    const text = String(key)
    if (typeof key === 'number' || /^[\d.]+$/.test(text)) return text
    const words = text
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/[\s_\-]+/)
        .filter(Boolean)
    if (words.length === 0) return text
    return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}
