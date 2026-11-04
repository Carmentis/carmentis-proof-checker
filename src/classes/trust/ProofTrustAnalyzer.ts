import {
    CryptoEncoderFactory,
    KeyAttestationJwt,
    LinkResolver,
    PublicSignatureComparator,
    ResolverNodeMapper,
    ResolverPath,
    Secp256k1PublicSignatureKey,
    X509,
    type ComparablePublicKey,
    type JsonObject,
    type MappedNode,
    type Provider,
    type ResolverReport,
} from '@cmts-dev/carmentis-sdk-core'
import { identifyParties } from './PartyIdentifier'
import { checkSdJwt, type SdJwtCheck } from './SdJwtChecker'
import type {
    CertificateInfo,
    CertificateView,
    DisclosedClaim,
    DistinguishedNameEntry,
    EvidenceKind,
    KeyAttestationView,
    Mismatch,
    Party,
    TrustCard,
    TrustEvidence,
    TrustLevel,
    TrustReport,
    TrustSegment,
    TrustTreeNode,
    Truster,
    UnresolvedTag,
    Verdict,
} from './types'
import { TOKEN_CLAIMS } from './types'

type Path = (string | number)[]

/** Tags that must leave a resolution node behind when they resolve successfully. */
const TAG_NODE_TYPES: Record<string, string[]> = {
    __link__: ['microblock', 'section'],
    __signature__: ['signature'],
    __digest__: ['digestData'],
    __vc__: ['vc'],
    __vp__: ['vp'],
    __certificate__: ['certificate'],
}

/** The raw tag key that stands in the data for a node of a given type, until the tag is resolved. */
const TYPE_TAG: Record<string, string> = {
    microblock: '__link__',
    section: '__link__',
    signature: '__signature__',
    vc: '__vc__',
    vp: '__vp__',
    digestData: '__digest__',
    certificate: '__certificate__',
}

const MAX_MISMATCHES = 200

export interface AnalyzerInput {
    linkedJson: JsonObject
    /** The JSON recomputed locally by the checker. */
    resolvedJson: JsonObject
    /** The resolved JSON as claimed by the proof file. */
    claimedResolvedJson: JsonObject
    report: ResolverReport
    /** Raw record data of the microblocks reached through links (tags still unresolved inside). */
    hydrated?: unknown[]
    /** When given, the anchoring parties are identified through the chain. */
    provider?: Provider
}

interface SignatureTag {
    publicKey?: string
    context?: Record<string, unknown>
    payload?: unknown
}

interface CredentialCheck extends SdJwtCheck {
    certificates: CertificateInfo[]
}

/** The three shapes a `__certificate__` tag takes in resolved JSON: PEM -> x509, X5C -> x509Chain, JWT -> keyAttestation. */
type CertificateForm = 'x509' | 'x509Chain' | 'keyAttestation'

/** A `__certificate__` tag, decoded from the raw tag, and the party its key was linked to. */
interface CertificateCheck {
    form: CertificateForm
    /** Serial number of the leaf certificate: with the form, it identifies the tag in resolved JSON. */
    serial: string
    certificates: CertificateInfo[]
    /** The public key of the leaf certificate itself. Only the party holding it may borrow the certificate's name. */
    certKey?: ComparablePublicKey
    /** For key attestations: the key the certificate vouches for. It is not the key of the certificate. */
    attestedKeyObject?: ComparablePublicKey
    /** Attested key as written in the tag, for key attestations. */
    attestedKey?: string
    /** Set for key attestations whose JWT signature did not verify. */
    signatureInvalid?: boolean
    /** The known party whose key equals the key of the certificate. */
    party?: { id: string; kind: 'key' | 'issuer' }
    /** The known party whose key equals the attested key. */
    attestedParty?: { id: string; kind: 'key' | 'issuer' }
}

interface Context {
    /** Signature / credential tags (by parent + node) whose covered data does not match the proof file. */
    skipped: Set<string>
    /** Keys, per parent path, that carry a credential node: they all come from the same credential. */
    vcKeysByParent: Map<string, string[]>
    resolvedJson: unknown
    signatures: SignatureTag[]
    credentials: CredentialCheck[]
    certificates: CertificateCheck[]
    /** Keys, per parent path and signing key, that carry a signature node: they all come from one signature tag. */
    signatureKeysByParent: Map<string, string[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getAt(root: unknown, path: Path): unknown {
    let current = root
    for (const segment of path) {
        if (Array.isArray(current) || isRecord(current)) {
            current = (current as Record<string | number, unknown>)[segment]
        } else {
            return undefined
        }
    }
    return current
}

function sameValue(a: unknown, b: unknown) {
    return JSON.stringify(a) === JSON.stringify(b)
}

function formatDate(date: Date | null | undefined) {
    return date ? date.toLocaleDateString() : undefined
}

async function describeX509(certificates: X509[]): Promise<CertificateInfo[]> {
    return Promise.all(
        certificates.map(async (certificate) => {
            const info = await certificate.getInformation()
            return {
                subject: certificate.getSubject(),
                commonName: certificate.getSubjectDN()['2.5.4.3']?.values?.[0],
                issuer: certificate.getIssuer(),
                issuerCommonName: certificate.getIssuerDN()['2.5.4.3']?.values?.[0],
                notBefore: info.notBefore,
                notAfter: info.notAfter,
                selfSigned: info.selfSigned,
            }
        }),
    )
}

async function describeCertificates(x5c: unknown): Promise<CertificateInfo[]> {
    if (!Array.isArray(x5c)) return []
    try {
        return await describeX509(X509.fromX5c(x5c as string[]))
    } catch {
        return []
    }
}

/**
 * Certificates an issuer announces in its JWK. They only describe the issuer if the leaf certificate holds
 * the very key of the issuer: otherwise the issuer would borrow the identity of somebody else.
 */
async function issuerCertificates(check: SdJwtCheck): Promise<CertificateInfo[]> {
    const x5c = check.issuerJwk?.x5c
    if (!check.issuer || !Array.isArray(x5c)) return []
    try {
        const certificates = X509.fromX5c(x5c)
        const [certificateKey, issuerKey] = await Promise.all([
            certificates[0]?.getPublicKey(),
            decodePublicKey(check.issuer),
        ])
        if (!certificateKey || !issuerKey) return []
        return (await PublicSignatureComparator.areEquals(certificateKey, issuerKey))
            ? await describeX509(certificates)
            : []
    } catch {
        return []
    }
}

/** Decode a public key written as a Carmentis / did:jwk string, or as the hex bytes of a secp256k1 key. */
async function decodePublicKey(encoded: string): Promise<ComparablePublicKey | undefined> {
    try {
        return await CryptoEncoderFactory.defaultStringSignatureEncoder().decodePublicKey(encoded)
    } catch {
        if (!/^(?:[0-9a-f]{2})+$/i.test(encoded) || ![66, 130].includes(encoded.length)) return undefined
        const bytes = Uint8Array.from(encoded.match(/../g)!, (byte) => parseInt(byte, 16))
        return new Secp256k1PublicSignatureKey(bytes)
    }
}

/**
 * Decode a `__certificate__` tag (PEM, X5C or KEY_ATTESTATION_JWT). The key it holds, or attests, is
 * kept so it can be compared with the keys of the parties.
 */
async function inspectCertificateTag(tag: Record<string, unknown>): Promise<CertificateCheck | null> {
    try {
        let form: CertificateForm
        let certificates: X509[]
        let attestedKeyObject: ComparablePublicKey | undefined
        let attestedKey: string | undefined
        let signatureInvalid = false
        if (tag.type === 'PEM' && typeof tag.pem === 'string') {
            form = 'x509'
            certificates = [X509.fromString(tag.pem)]
        } else if (tag.type === 'X5C' && Array.isArray(tag.x5c)) {
            form = 'x509Chain'
            certificates = X509.fromX5c(tag.x5c as string[])
        } else if (tag.type === 'KEY_ATTESTATION_JWT' && typeof tag.jwt === 'string') {
            form = 'keyAttestation'
            const attestation = await new KeyAttestationJwt(tag.jwt).decode()
            certificates = X509.fromX5c(attestation.x5c)
            attestedKey = attestation.subject
            attestedKeyObject = await decodePublicKey(attestation.subject)
            signatureInvalid = !attestation.signatureValid
        } else {
            return null
        }
        const leaf = certificates[0]
        if (!leaf) return null
        const certKey = await leaf.getPublicKey().catch(() => undefined)
        return {
            form,
            serial: (await leaf.getInformation()).serialNumber,
            certificates: await describeX509(certificates),
            certKey,
            attestedKeyObject,
            attestedKey,
            signatureInvalid,
        }
    } catch {
        return null
    }
}

/**
 * Sections reached through links are resolved by the SDK without leaving their raw content behind:
 * load them again so the tags inside (certificates, signatures...) can be inspected.
 */
async function loadLinkedSections(report: ResolverReport, provider: Provider | undefined): Promise<unknown[]> {
    if (!provider) return []
    const wanted = new Map<string, { vbId: string; height: number; index: number }>()
    for (const nodes of report.nodes.values()) {
        for (const node of nodes) {
            if (node.type !== 'section') continue
            wanted.set(`${node.vbId}/${node.height}/${node.index}`, node)
        }
    }
    const sections = await Promise.all(
        [...wanted.values()].map(({ vbId, height, index }) =>
            LinkResolver.getSection(provider, { mb: { vb: { id: vbId }, height }, index })
                .then((found) => found.section as unknown)
                .catch(() => undefined),
        ),
    )
    return sections.filter((section) => section !== undefined)
}

/** Read a certificate back from the resolved JSON, for when the raw tag is out of reach. */
function certificateInfoFromResolved(value: unknown): CertificateInfo | undefined {
    const view = toCertificateView(value)
    if (!view) return undefined
    const flatten = (entries: DistinguishedNameEntry[]) => entries.map((e) => `${e.name}=${e.value}`).join(', ')
    const issuer = isRecord(value) ? toDistinguishedName(value.issuer) : []
    return {
        subject: flatten(view.subject),
        commonName: view.commonName,
        issuer: flatten(issuer),
        issuerCommonName: issuer.find((e) => e.name === 'CN')?.value,
        notBefore: view.notBefore,
        notAfter: view.notAfter,
        selfSigned: view.selfSigned,
    }
}

/**
 * Key attestations announce the attested key in the resolved JSON (`subject`): that is enough to link them
 * with a party, even when the raw tag could not be recovered.
 */
async function attestationsFromResolved(resolved: unknown, known: CertificateCheck[]): Promise<CertificateCheck[]> {
    const found: CertificateCheck[] = []
    const jobs: Promise<void>[] = []
    const visit = (value: unknown) => {
        if (Array.isArray(value)) return value.forEach(visit)
        if (!isRecord(value)) return
        const attestation = value.keyAttestation
        if (isRecord(attestation) && typeof attestation.subject === 'string' && Array.isArray(attestation.x509Chain)) {
            const serial = leafSerial('keyAttestation', attestation)
            const subject = attestation.subject
            if (typeof serial === 'string' && !known.some((c) => c.form === 'keyAttestation' && c.serial === serial)) {
                const certificates = attestation.x509Chain.flatMap((c) => certificateInfoFromResolved(c) ?? [])
                jobs.push(
                    decodePublicKey(subject).then((key) => {
                        found.push({ form: 'keyAttestation', serial, certificates, attestedKeyObject: key, attestedKey: subject })
                    }),
                )
            }
        }
        Object.values(value).forEach(visit)
    }
    visit(resolved)
    await Promise.all(jobs)
    return found
}

/**
 * Link each certificate with the party holding the same public key. Keys come from different worlds
 * (Carmentis keys, JWKs, Web Crypto keys): the SDK comparator reduces them to a canonical form.
 */
async function linkCertificates(
    certificates: CertificateCheck[],
    candidates: Map<string, 'key' | 'issuer'>,
) {
    const keys = await Promise.all(
        [...candidates].map(async ([id, kind]) => ({ id, kind, key: await decodePublicKey(id) })),
    )
    const find = async (key: ComparablePublicKey | undefined) => {
        if (!key) return undefined
        for (const candidate of keys) {
            if (!candidate.key) continue
            const same = await PublicSignatureComparator.areEquals(key, candidate.key).catch(() => false)
            if (same) return { id: candidate.id, kind: candidate.kind }
        }
        return undefined
    }
    await Promise.all(
        certificates.map(async (certificate) => {
            certificate.party = await find(certificate.certKey)
            certificate.attestedParty = await find(certificate.attestedKeyObject)
        }),
    )
}

/**
 * Collect the signature and credential tags found in the given sources. Credentials are decoded and
 * their issuer signature is re-checked here, since the SDK discards that result.
 */
async function collectTags(sources: unknown[]) {
    const signatures: SignatureTag[] = []
    const credentials: CredentialCheck[] = []
    const certificates: CertificateCheck[] = []
    const seenJwts = new Set<string>()
    const seenCertificates = new Set<string>()
    const jobs: Promise<void>[] = []

    const visit = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(visit)
            return
        }
        if (!isRecord(value)) return
        const signature = value.__signature__
        if (isRecord(signature)) {
            signatures.push({
                publicKey: typeof signature.publicKey === 'string' ? signature.publicKey : undefined,
                context: isRecord(signature.context) ? signature.context : undefined,
                payload: signature.payload,
            })
        }
        const certificate = value.__certificate__
        if (isRecord(certificate) && !seenCertificates.has(JSON.stringify(certificate))) {
            seenCertificates.add(JSON.stringify(certificate))
            jobs.push(
                inspectCertificateTag(certificate).then((check) => {
                    if (check) certificates.push(check)
                }),
            )
        }
        for (const tag of ['__vc__', '__vp__']) {
            const payload = value[tag]
            if (!isRecord(payload)) continue
            const jwt = payload.sdjwt_ietf ?? payload.__sdjwt_ietf__
            if (typeof jwt !== 'string' || seenJwts.has(jwt)) continue
            seenJwts.add(jwt)
            jobs.push(
                checkSdJwt(jwt).then(async (check) => {
                    credentials.push({ ...check, certificates: await issuerCertificates(check) })
                }),
            )
        }
        for (const child of Object.values(value)) visit(child)
    }

    sources.forEach(visit)
    await Promise.all(jobs)
    return { signatures, credentials, certificates }
}

function buildEvidence(mapped: MappedNode, ctx: Context): TrustEvidence {
    const node = mapped.node
    const base = { attachedAt: mapped.path, inherited: mapped.depth > 0 }
    const key = mapped.path[mapped.path.length - 1] ?? ''
    const value = getAt(ctx.resolvedJson, mapped.path)
    switch (node.type) {
        case 'microblock':
            return {
                ...base,
                kind: 'onchain',
                title: `Microblock #${node.height}`,
                reason:
                    'This data was read from a microblock of the blockchain. Its fields were rebuilt from the proof and checked against the Merkle root stored on-chain, so they cannot have been altered after being recorded.',
                details: [
                    { label: 'Virtual blockchain', value: node.vbId },
                    { label: 'Height', value: String(node.height) },
                    { label: 'Microblock hash', value: node.hash },
                ],
                party: { id: node.publicKey, kind: 'key', role: 'author' },
                origin: { vbId: node.vbId, height: node.height },
                verification: { status: 'verified', label: 'Verified' },
            }
        case 'section':
            return {
                ...base,
                kind: 'onchain',
                title: `Section ${node.index} of microblock #${node.height}`,
                reason:
                    'This data is the content of a section of a microblock found on the blockchain.',
                details: [
                    { label: 'Virtual blockchain', value: node.vbId },
                    { label: 'Height', value: String(node.height) },
                    { label: 'Section', value: String(node.index) },
                    { label: 'Microblock hash', value: node.microblockHash },
                ],
                party: { id: node.publicKey, kind: 'key', role: 'author' },
                origin: { vbId: node.vbId, height: node.height },
                verification: { status: 'verified', label: 'Found on-chain' },
            }
        case 'signature': {
            // All keys a signature produced share its tag. A key whose value is identical in two payloads signed
            // by the same key (sender and recipient being one person, say) must not pull its sibling keys apart:
            // pick the tag that explains most of them.
            const parent = mapped.path.slice(0, -1)
            const siblingKeys = ctx.signatureKeysByParent.get(`${JSON.stringify(parent)}|${node.publicKey}`) ?? [String(key)]
            const score = (s: SignatureTag) =>
                isRecord(s.payload)
                    ? siblingKeys.filter(
                          (k) => k in (s.payload as Record<string, unknown>) && sameValue((s.payload as Record<string, unknown>)[k], getAt(ctx.resolvedJson, [...parent, k])),
                      ).length
                    : 0
            const tag = ctx.signatures
                .filter((s) => s.publicKey === node.publicKey)
                .sort((a, b) => score(b) - score(a))[0]
            const details = [{ label: 'Public key', value: node.publicKey }]
            if (typeof tag?.context?.purpose === 'string') {
                details.push({ label: 'Purpose', value: tag.context.purpose })
            }
            if (typeof tag?.context?.signedAt === 'number') {
                details.push({
                    label: 'Signed at',
                    value: new Date(tag.context.signedAt).toLocaleString(),
                })
            }
            return {
                ...base,
                kind: 'signed',
                title: 'Signature',
                reason:
                    'This data is the payload of a signature that verified against the public key below. The owner of this key is not identified yet: the signature shows that the holder of the key vouched for the data.',
                details,
                party: { id: node.publicKey, kind: 'key', role: 'signer' },
                verification: { status: 'verified', label: 'Verified' },
            }
        }
        case 'digestData':
            return {
                ...base,
                kind: 'digest',
                title: 'Digest match',
                reason:
                    'This data hashes to the digest it was linked with, so it is exactly the data the digest refers to. The digest itself only adds trust if it is anchored on-chain or signed.',
                details: [{ label: 'Digest', value: node.digest }],
                verification: { status: 'verified', label: 'Digest matches' },
            }
        case 'vc':
        case 'vp': {
            const title = node.type === 'vc' ? 'Verifiable credential' : 'Verifiable presentation'
            // All keys a tag produced share one credential: pick the one matching most of them, so a key
            // whose value happens to be identical in two credentials (iss, vct...) cannot split the card.
            const parent = mapped.path.slice(0, -1)
            const siblingKeys = ctx.vcKeysByParent.get(JSON.stringify(parent)) ?? [String(key)]
            const score = (c: CredentialCheck) =>
                siblingKeys.filter((k) => sameValue(c.claims[k], getAt(ctx.resolvedJson, [...parent, k]))).length
            const match = ctx.credentials
                .filter((c) => score(c) > 0)
                .sort((a, b) => score(b) - score(a) || Number(b.valid) - Number(a.valid))[0]
            const failed = match !== undefined && !match.valid
            const details: { label: string; value: string }[] = []
            if (match?.issuer) details.push({ label: 'Issuer', value: match.issuer })
            if (match?.subject) details.push({ label: 'Subject', value: match.subject })
            const validFrom = formatDate(match?.validFrom)
            const validUntil = formatDate(match?.validUntil)
            if (validFrom) details.push({ label: 'Valid from', value: validFrom })
            if (validUntil) details.push({ label: 'Valid until', value: validUntil })
            if (match?.keyBinding === 'valid') details.push({ label: 'Holder key binding', value: 'Valid' })
            if (match?.hasStatus) details.push({ label: 'Revocation status', value: 'Not verified' })
            return {
                ...base,
                kind: 'credential',
                title,
                failed,
                reason: failed
                    ? match?.problem === 'key-binding'
                        ? 'The holder key binding of this presentation did not verify when checked locally.'
                        : 'The issuer signature of this credential did not verify when checked locally.'
                    : match
                      ? `These are claims disclosed by an SD-JWT. The issuer signature${match.keyBinding === 'valid' ? ' and the holder key binding were' : ' was'} checked locally and ${match.keyBinding === 'valid' ? 'are' : 'is'} valid.${match.hasStatus ? ' The revocation status was not verified, so this credential may have been revoked.' : ''}`
                      : 'These are claims disclosed by an SD-JWT. The issuer signature could not be re-checked locally.',
                details,
                party: match?.issuer ? { id: match.issuer, kind: 'issuer', role: 'issuer' } : undefined,
                certificates: match?.certificates,
                subject: match?.subject,
                disclosed: match ? disclosedClaims(match.claims) : undefined,
                verification: failed
                    ? { status: 'failed', label: 'Failed' }
                    : match
                      ? {
                            status: 'verified',
                            label: 'Verified',
                            caveat: match.hasStatus ? 'Revocation not checked' : undefined,
                        }
                      : { status: 'unchecked', label: 'Not verified' },
            }
        }
        case 'certificate':
            return certificateEvidence(base, key, value, node, ctx)
    }
}

/** Serial number of the leaf certificate in a resolved `x509`, `x509Chain` or `keyAttestation` value. */
function leafSerial(form: CertificateForm, value: unknown): unknown {
    const leaf = (certificate: unknown) => (isRecord(certificate) && isRecord(certificate.info) ? certificate.info.serialNumber : undefined)
    if (!isRecord(value) && !Array.isArray(value)) return undefined
    if (form === 'x509') return leaf(value)
    if (form === 'x509Chain') return Array.isArray(value) ? leaf(value[0]) : undefined
    return isRecord(value) && Array.isArray(value.x509Chain) ? leaf(value.x509Chain[0]) : undefined
}

function certificateEvidence(
    base: { attachedAt: Path; inherited: boolean },
    key: string | number,
    value: unknown,
    node: { valid?: boolean },
    ctx: Context,
): TrustEvidence {
    const form = key as CertificateForm
    const serial = leafSerial(form, value)
    const check = ctx.certificates.find((c) => c.form === form && c.serial === serial)
    const attestation = form === 'keyAttestation'
    const details: { label: string; value: string }[] = []
    if (check?.certificates[0]?.commonName) details.push({ label: 'Subject', value: check.certificates[0].commonName })
    if (typeof serial === 'string') details.push({ label: 'Serial number', value: serial })
    if (check?.attestedKey) details.push({ label: 'Attested key', value: check.attestedKey })

    const linked = attestation ? check?.attestedParty : check?.party
    const common = {
        ...base,
        kind: 'certificate' as const,
        title: attestation ? 'Key attestation' : 'Certificate',
        details,
        certificates: check?.certificates,
        // The certificate describes the party holding its own key; an attestation names that party as the attester.
        // The attested key is only vouched for: it does not inherit the identity of the certificate.
        party: check?.party ? { ...check.party, role: attestation ? ('attester' as const) : ('certified' as const) } : undefined,
        attested: check?.attestedParty ? { ...check.attestedParty, role: 'attested' as const } : undefined,
    }
    if (linked) details.push({ label: 'Linked key', value: linked.id })
    // The SDK flags an attestation as invalid when its signature fails or its subject is not the signer.
    // A subject that matches a key found elsewhere in the proof is a link as good as being the signer.
    if (attestation && (check?.signatureInvalid || (node.valid === false && !linked))) {
        const badSignature = check?.signatureInvalid
        return {
            ...common,
            failed: badSignature ?? false,
            reason: badSignature
                ? 'The signature of this key attestation did not verify when checked locally, so the attested key cannot be relied upon.'
                : 'The attested key matches no key found in this proof, so it is not tied to any party here.',
            verification: badSignature
                ? { status: 'failed', label: 'Signature invalid' }
                : { status: 'unchecked', label: 'Key not linked' },
        }
    }
    if (linked) {
        return {
            ...common,
            reason: attestation
                ? 'This is a key attestation: a JWT signed with an X.509 certificate vouching for a public key. The attested key was compared with the keys of this proof and is the one used by the linked party. The certificate belongs to the attester, whose chain of trust is not evaluated yet.'
                : 'This is an X.509 certificate. Its public key was compared with the keys of this proof and is the one used by the linked party. The chain of trust of the certificate is not evaluated yet.',
            verification: { status: 'verified', label: 'Key matches', caveat: 'Chain not verified' },
        }
    }
    return {
        ...common,
        reason: `This is the content of an X.509 certificate. It was parsed, but ${attestation ? 'the attested key' : 'the public key of the certificate'} matches no key found in this proof and its chain of trust is not evaluated yet.`,
        verification: { status: 'unchecked', label: 'Not linked to a party' },
    }
}

const SKIPPABLE: EvidenceKind[] = ['signed', 'credential']

/** All values one tag produced share its parent and its node: that pair identifies the tag. */
function tagKey(path: Path, node: unknown) {
    return `${JSON.stringify(path.slice(0, -1))}|${JSON.stringify(node)}`
}

/** A signature or presentation over data that does not match the file cannot be trusted: skip its check. */
function toEvidence(mapped: MappedNode, ctx: Context): TrustEvidence {
    const evidence = buildEvidence(mapped, ctx)
    if (!SKIPPABLE.includes(evidence.kind) || !ctx.skipped.has(tagKey(mapped.path, mapped.node))) return evidence
    const what = evidence.kind === 'signed' ? 'signature' : 'presentation'
    return {
        ...evidence,
        skipped: true,
        failed: false,
        verification: { status: 'unchecked', label: 'Not checked' },
        warning: `The ${what} was not checked: the data it covers does not match what the proof file claims. Values that differ are highlighted in red.`,
    }
}

function computeLevel(evidence: TrustEvidence[]): TrustLevel {
    if (evidence.some((e) => e.failed)) return 'failed'
    // A skipped check proves nothing: only evidence that was actually verified counts.
    const has = (kind: EvidenceKind) => evidence.some((e) => e.kind === kind && !e.skipped)
    if (has('onchain') && has('signed')) return 'onchain-signed'
    if (has('onchain')) return 'onchain'
    if (has('signed') || has('credential')) return 'authenticated'
    return 'untrusted'
}

function deepDiff(claimed: unknown, recomputed: unknown, path: Path, out: Mismatch[]) {
    if (out.length >= MAX_MISMATCHES) return
    if (Array.isArray(claimed) && Array.isArray(recomputed)) {
        const length = Math.max(claimed.length, recomputed.length)
        for (let i = 0; i < length; i++) deepDiff(claimed[i], recomputed[i], [...path, i], out)
        return
    }
    if (isRecord(claimed) && isRecord(recomputed)) {
        const keys = new Set([...Object.keys(claimed), ...Object.keys(recomputed)])
        for (const key of keys) deepDiff(claimed[key], recomputed[key], [...path, key], out)
        return
    }
    if (!sameValue(claimed, recomputed)) {
        out.push({ path, claimed, recomputed })
    }
}

function findUnresolvedTags(linkedJson: unknown, report: ResolverReport): UnresolvedTag[] {
    const entries = [...report.nodes.entries()].map(([key, nodes]) => ({
        path: JSON.parse(key) as Path,
        types: nodes.map((n) => n.type as string),
    }))
    const unresolved: UnresolvedTag[] = []

    const visit = (value: unknown, path: Path) => {
        if (Array.isArray(value)) {
            value.forEach((item, i) => visit(item, [...path, i]))
            return
        }
        if (!isRecord(value)) return
        for (const [tag, expected] of Object.entries(TAG_NODE_TYPES)) {
            if (!(tag in value)) continue
            const resolved = entries.some(
                (entry) =>
                    entry.path.length === path.length + 1 &&
                    path.every((segment, i) => entry.path[i] === segment) &&
                    entry.types.some((type) => expected.includes(type)),
            )
            if (!resolved) {
                unresolved.push({
                    tag,
                    path,
                    reason:
                        'The checker could not resolve this element: the link may be unreachable, the proof for it may be missing or invalid, or a signature or digest did not match. Its content is not part of the verified data.',
                })
            }
        }
        for (const [key, child] of Object.entries(value)) {
            if (key in TAG_NODE_TYPES) continue
            visit(child, [...path, key])
        }
    }

    visit(linkedJson, [])
    return unresolved
}

/**
 * The SDK attaches a resolution node to every key a tag produced, not to the object holding the
 * tag. Siblings sharing the same evidence therefore come from one tag: group them into a card.
 */
function toSegments(children: TrustTreeNode[], nextId: () => string, layer = 0): TrustSegment[] {
    const segments: TrustSegment[] = []
    const cards = new Map<string, TrustCard>()
    for (const child of children) {
        // Evidence is ordered outermost first: layer N is the Nth tag wrapping this value.
        const evidence = child.own[layer]
        if (!evidence) {
            segments.push({ type: 'node', node: child })
            continue
        }
        const signature = JSON.stringify([
            evidence.kind,
            evidence.title,
            evidence.details,
            evidence.party?.id,
            evidence.failed ?? false,
        ])
        let card = cards.get(signature)
        if (!card) {
            card = {
                type: 'card',
                id: nextId(),
                evidence: [evidence],
                level: child.level,
                children: [],
                segments: [],
                paths: [],
            }
            cards.set(signature, card)
            segments.push(card)
        }
        card.children.push(child)
        card.paths.push(child.path.join('.'))
    }
    for (const card of cards.values()) card.segments = toSegments(card.children, nextId, layer + 1)
    return segments
}

function toDistinguishedName(value: unknown): DistinguishedNameEntry[] {
    if (!isRecord(value)) return []
    return Object.values(value).flatMap((entry) =>
        isRecord(entry) && Array.isArray(entry.values)
            ? [{ name: String(entry.shortName ?? ''), value: entry.values.join(', ') }]
            : [],
    )
}

function toCertificateView(value: unknown): CertificateView | null {
    if (!isRecord(value) || !isRecord(value.info) || !isRecord(value.subject)) return null
    const subject = toDistinguishedName(value.subject)
    return {
        commonName: subject.find((e) => e.name === 'CN')?.value,
        subject,
        issuer: toDistinguishedName(value.issuer),
        notBefore: String(value.info.notBefore ?? ''),
        notAfter: String(value.info.notAfter ?? ''),
        serialNumber: String(value.info.serialNumber ?? ''),
        selfSigned: value.info.selfSigned === true,
    }
}

/** `x509Chain` (array) and `x509` (object) are the shapes certificates take in resolved JSON. */
function findCertificates(key: string | number | null, value: unknown): CertificateView[] | undefined {
    const candidates = key === 'x509Chain' && Array.isArray(value) ? value : key === 'x509' ? [value] : null
    if (!candidates || candidates.length === 0) return undefined
    const views = candidates.map(toCertificateView)
    return views.every((v): v is CertificateView => v !== null) ? views : undefined
}

function optionalString(value: unknown) {
    return typeof value === 'string' ? value : undefined
}

function findKeyAttestation(key: string | number | null, value: unknown): KeyAttestationView | undefined {
    if (key !== 'keyAttestation' || !isRecord(value) || typeof value.subject !== 'string') return undefined
    const chain = Array.isArray(value.x509Chain) ? value.x509Chain.map(toCertificateView) : []
    return {
        subject: value.subject,
        issuedOn: optionalString(value.issuedOn),
        notBefore: optionalString(value.notBefore),
        expiresOn: optionalString(value.expiresOn),
        signatureValid: typeof value.signatureValid === 'boolean' ? value.signatureValid : undefined,
        boundToSigner: typeof value.boundToSigner === 'boolean' ? value.boundToSigner : undefined,
        certificates: chain.filter((c): c is CertificateView => c !== null),
    }
}

function disclosedClaims(claims: Record<string, unknown>): DisclosedClaim[] {
    return Object.entries(claims)
        .filter(([name]) => !TOKEN_CLAIMS.has(name))
        .map(([name, value]) => ({ name, value: typeof value === 'string' ? value : JSON.stringify(value) }))
}

/**
 * A readable name out of disclosed claims: a full name if there is one, else the most identifying
 * well-known claim, else the only claim. With several unrelated claims there is no honest single name.
 */
function claimName(claims: DisclosedClaim[]): string | undefined {
    const get = (name: string) => claims.find((c) => c.name === name)?.value
    const fullName = get('name') ?? [get('given_name'), get('family_name')].filter(Boolean).join(' ')
    if (fullName) return fullName
    for (const name of ['email', 'preferred_username', 'username', 'phone_number']) {
        if (get(name)) return get(name)
    }
    return claims.length === 1 ? claims[0]!.value : undefined
}

/** Prefer what the chain tells us (organization), then a certificate subject. */
function nameOf(party: Party): string | undefined {
    if (party.identity?.isOrganizationAccount && party.identity.organization) {
        return party.identity.organization.name
    }
    const disclosed = claimName(party.claims)
    if (disclosed) return disclosed
    const commonName = party.certificates[0]?.commonName
    if (commonName) return commonName
    if (party.identity?.organization) return `Key of ${party.identity.organization.name}`
    return undefined
}

function shortId(id: string) {
    return id.length > 24 ? `${id.slice(0, 14)}…${id.slice(-6)}` : id
}

function collectParties(root: TrustTreeNode): Party[] {
    const parties = new Map<string, Party>()
    const visitNode = (node: TrustTreeNode) => node.segments.forEach(visitSegment)
    const visitSegment = (segment: TrustSegment) => {
        if (segment.type === 'node') {
            visitNode(segment.node)
            return
        }
        for (const evidence of segment.evidence) {
            const refs = [
                ...(evidence.party ? [evidence.party] : []),
                ...(evidence.attested ? [evidence.attested] : []),
                ...(evidence.subject
                    ? [{ id: evidence.subject, kind: 'key' as const, role: 'subject' as const }]
                    : []),
            ]
            for (const ref of refs) {
                let party = parties.get(ref.id)
                if (!party) {
                    party = {
                        id: ref.id,
                        kind: ref.kind,
                        label: shortId(ref.id),
                        claims: [],
                        appearances: [],
                        certificates: [],
                        trustedBy: [],
                    }
                    parties.set(ref.id, party)
                }
                if (evidence.certificates?.length && party.certificates.length === 0 && (ref.role === 'issuer' || ref.role === 'certified' || ref.role === 'attester')) {
                    party.certificates = evidence.certificates
                }
                const addTruster = (truster: Truster) => {
                    if (!party.trustedBy.some((t) => t.via === truster.via && t.partyId === truster.partyId && t.name === truster.name)) {
                        party.trustedBy.push(truster)
                    }
                }
                // The authority that issued the certificate of a key vouches for that key.
                const leaf = evidence.certificates?.[0]
                if (leaf && !leaf.selfSigned && (ref.role === 'certified' || ref.role === 'issuer' || ref.role === 'attester')) {
                    addTruster({ via: 'certificate', name: leaf.issuerCommonName ?? leaf.issuer })
                }
                // The holder of the certificate that signed a key attestation vouches for the attested key.
                if (ref.role === 'attested' && evidence.party) {
                    addTruster({ via: 'attestation', partyId: evidence.party.id })
                } else if (ref.role === 'attested') {
                    addTruster({ via: 'attestation', name: evidence.certificates?.[0]?.commonName })
                }
                // The issuer of a credential vouches for the claims about its subject.
                if (ref.role === 'subject' && evidence.party?.role === 'issuer') {
                    addTruster({ via: 'credential', partyId: evidence.party.id })
                }
                if (ref.role === 'subject') {
                    for (const claim of evidence.disclosed ?? []) {
                        if (!party.claims.some((c) => c.name === claim.name && c.value === claim.value)) {
                            party.claims.push(claim)
                        }
                    }
                }
                party.appearances.push({
                    cardId: segment.id,
                    role: ref.role,
                    title: evidence.title,
                    covers: segment.paths,
                    level: segment.level,
                    origin: evidence.origin,
                })
            }
        }
        segment.segments.forEach(visitSegment)
    }
    visitNode(root)
    return [...parties.values()]
}

export async function analyzeProof(input: AnalyzerInput): Promise<TrustReport> {
    const mapper = new ResolverNodeMapper(input.report.nodes)
    const sections = await loadLinkedSections(input.report, input.provider)
    const { signatures, credentials, certificates } = await collectTags([
        input.linkedJson,
        ...(input.hydrated ?? []),
        ...sections,
    ])
    certificates.push(...(await attestationsFromResolved(input.resolvedJson, certificates)))
    // Every key the proof designates: a certificate can be linked with any of them.
    const candidates = new Map<string, 'key' | 'issuer'>()
    const addCandidate = (id: unknown, kind: 'key' | 'issuer') => {
        if (typeof id === 'string' && !candidates.has(id)) candidates.set(id, kind)
    }
    for (const nodes of input.report.nodes.values()) {
        for (const node of nodes) addCandidate((node as { publicKey?: unknown }).publicKey, 'key')
    }
    for (const signature of signatures) addCandidate(signature.publicKey, 'key')
    for (const credential of credentials) addCandidate(credential.issuer, 'issuer')
    await linkCertificates(certificates, candidates)
    const mismatches: Mismatch[] = []
    deepDiff(input.claimedResolvedJson, input.resolvedJson, [], mismatches)

    const skipped = new Set<string>()
    for (const [serialized, nodes] of input.report.nodes) {
        const path = JSON.parse(serialized) as Path
        const mismatched = mismatches.some((m) => path.every((segment, i) => m.path[i] === segment))
        if (!mismatched) continue
        for (const node of nodes) {
            if (node.type === 'signature' || node.type === 'vc' || node.type === 'vp') skipped.add(tagKey(path, node))
        }
    }

    const vcKeysByParent = new Map<string, string[]>()
    for (const [serialized, nodes] of input.report.nodes) {
        if (!nodes.some((n) => n.type === 'vc' || n.type === 'vp')) continue
        const path = JSON.parse(serialized) as Path
        const parent = JSON.stringify(path.slice(0, -1))
        vcKeysByParent.set(parent, [...(vcKeysByParent.get(parent) ?? []), String(path[path.length - 1])])
    }
    const signatureKeysByParent = new Map<string, string[]>()
    for (const [serialized, nodes] of input.report.nodes) {
        const path = JSON.parse(serialized) as Path
        for (const node of nodes) {
            if (node.type !== 'signature') continue
            const id = `${JSON.stringify(path.slice(0, -1))}|${node.publicKey}`
            signatureKeysByParent.set(id, [...(signatureKeysByParent.get(id) ?? []), String(path[path.length - 1])])
        }
    }
    const ctx: Context = { skipped, vcKeysByParent, resolvedJson: input.resolvedJson, signatures, credentials, certificates, signatureKeysByParent }
    const counts: Record<TrustLevel, number> = {
        untrusted: 0,
        authenticated: 0,
        onchain: 0,
        'onchain-signed': 0,
        failed: 0,
    }
    let totalLeaves = 0
    let cardCount = 0
    const nextId = () => `trust-card-${++cardCount}`

    /**
     * A tag nested in the output of another one (a certificate inside a linked section, say) leaves the
     * outer node on the raw tag key, which is replaced by the inner output. Recover those outer nodes so
     * the inner values are wrapped by them.
     */
    const outerNodesOf = (parent: Path, innerTypes: string[]): MappedNode[] => {
        const outer: MappedNode[] = []
        let types = innerTypes
        for (let guard = 0; guard < 4 && types.length > 0; guard++) {
            const found = types.flatMap((type) => {
                const tag = TYPE_TAG[type]
                return tag ? mapper.map(new ResolverPath([...parent, tag])).filter((m) => m.depth === 0) : []
            })
            if (found.length === 0) break
            outer.unshift(...found)
            types = found.map((m) => m.node.type as string)
        }
        return outer
    }

    const evidenceAt = (path: Path): TrustEvidence[] => {
        const mapped = mapper.map(new ResolverPath([...path])).sort((a, b) => a.depth - b.depth)
        // Wrapping nodes of every node that applies here; for values deeper than the tag they are inherited too.
        const seen = new Set<string>()
        const outer = mapped
            .flatMap((m) =>
                outerNodesOf(m.path.slice(0, -1), [m.node.type as string]).map((o) => ({ ...o, depth: m.depth })),
            )
            .filter((o) => {
                const id = JSON.stringify([o.path, o.node])
                return !seen.has(id) && seen.add(id)
            })
        return [...outer, ...mapped].map((m) => toEvidence(m, ctx))
    }

    const build = (value: unknown, path: Path, key: string | number | null): TrustTreeNode => {
        const evidence = evidenceAt(path)
        const own = evidence.filter((e) => !e.inherited)
        const level = computeLevel(evidence)
        if (Array.isArray(value) || isRecord(value)) {
            const entries: [string | number, unknown][] = Array.isArray(value)
                ? value.map((v, i) => [i, v])
                : Object.entries(value)
            const children = entries.map(([k, v]) => build(v, [...path, k], k))
            if (children.length > 0) {
                return {
                    key,
                    path,
                    type: Array.isArray(value) ? 'array' : 'object',
                    children,
                    level,
                    own,
                    evidence,
                    segments: toSegments(children, nextId),
                    certificates: findCertificates(key, value),
                    keyAttestation: findKeyAttestation(key, value),
                }
            }
        }
        totalLeaves++
        counts[level]++
        return { key, path, type: 'leaf', value, children: [], level, own, evidence, segments: [] }
    }

    const root = build(input.resolvedJson, [], null)

    const unresolved = findUnresolvedTags(input.linkedJson, input.report)

    let verdict: Verdict = 'verified'
    if (counts.untrusted > 0) verdict = 'limited'
    if (mismatches.length > 0 || unresolved.length > 0 || counts.failed > 0) verdict = 'failed'

    const parties = collectParties(root)
    const vbIdentities = input.provider ? await identifyParties(parties, input.provider) : {}
    for (const party of parties) party.name = nameOf(party)

    return { root, parties, vbIdentities, unresolved, mismatches, counts, totalLeaves, verdict }
}
