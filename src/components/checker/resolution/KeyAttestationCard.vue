<template>
    <div class="space-y-3 text-sm">
        <section class="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-900/40">
            <p class="flex items-center gap-2 font-semibold text-gray-900 dark:text-gray-100">
                <i class="pi pi-key text-gray-500" aria-hidden="true"></i>
                Attested key
                <span v-if="partyName" class="rounded-md bg-gray-200 px-1.5 py-0.5 text-xs font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200">
                    {{ partyName }}
                </span>
            </p>
            <p class="mt-1.5 break-all rounded-lg bg-white p-2 font-mono text-xs text-gray-800 ring-1 ring-gray-200 dark:bg-gray-800 dark:text-gray-200 dark:ring-gray-700">
                {{ attestation.subject }}
            </p>
            <p class="mt-1 text-xs text-gray-500">The key this attestation vouches for.</p>
        </section>

        <section class="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-900/40">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="flex items-center gap-2 font-semibold text-gray-900 dark:text-gray-100">
                    <i class="pi pi-calendar text-gray-500" aria-hidden="true"></i>
                    Validity
                </p>
                <span class="rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset" :class="validity.class">
                    {{ validity.label }}
                </span>
            </div>
            <dl class="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
                <template v-for="row in dates" :key="row.label">
                    <dt class="uppercase tracking-wide text-gray-500">{{ row.label }}</dt>
                    <dd class="font-mono text-gray-800 dark:text-gray-200">{{ row.value }}</dd>
                </template>
            </dl>
        </section>

        <section
            v-if="checks.length"
            class="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-900/40"
        >
            <p class="flex items-center gap-2 font-semibold text-gray-900 dark:text-gray-100">
                <i class="pi pi-verified text-gray-500" aria-hidden="true"></i>
                Checks
            </p>
            <ul class="mt-2 space-y-1.5">
                <li v-for="check in checks" :key="check.label" class="flex items-start gap-2 text-xs">
                    <i
                        class="pi mt-0.5"
                        :class="check.ok ? 'pi-check-circle text-green-600 dark:text-green-400' : 'pi-times-circle text-red-600 dark:text-red-400'"
                        aria-hidden="true"
                    ></i>
                    <span>
                        <span class="font-medium text-gray-900 dark:text-gray-100">{{ check.label }}</span>
                        <span class="block text-gray-500">{{ check.detail }}</span>
                    </span>
                </li>
            </ul>
        </section>

        <section v-if="attestation.certificates.length">
            <p class="mb-1 flex items-center gap-2 font-semibold text-gray-900 dark:text-gray-100">
                <i class="pi pi-shield text-gray-500" aria-hidden="true"></i>
                Signing certificate
            </p>
            <CertificateChainCard :certificates="attestation.certificates" />
        </section>
    </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { KeyAttestationView } from '@/classes/trust/types'
import CertificateChainCard from './CertificateChainCard.vue'
import { usePartyNames } from './partyContext'

const props = defineProps<{ attestation: KeyAttestationView }>()

const names = usePartyNames()
const partyName = computed(() => names.value[props.attestation.subject])

function formatDate(value: string | undefined) {
    if (!value) return undefined
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

const dates = computed(() =>
    [
        { label: 'Issued on', value: formatDate(props.attestation.issuedOn) },
        { label: 'Valid from', value: formatDate(props.attestation.notBefore) },
        { label: 'Expires on', value: formatDate(props.attestation.expiresOn) },
    ].flatMap((row) => (row.value ? [{ label: row.label, value: row.value }] : [])),
)

const validity = computed(() => {
    const now = Date.now()
    const from = props.attestation.notBefore ? new Date(props.attestation.notBefore).getTime() : Number.NaN
    const until = props.attestation.expiresOn ? new Date(props.attestation.expiresOn).getTime() : Number.NaN
    const good = 'bg-green-50 text-green-800 ring-green-200 dark:bg-green-900/20 dark:text-green-300 dark:ring-green-800/60'
    const warn = 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-900/20 dark:text-amber-300 dark:ring-amber-800/60'
    if (now < from) return { label: 'Not yet valid', class: warn }
    if (now > until) return { label: 'Expired', class: warn }
    return { label: 'Within validity period', class: good }
})

const checks = computed(() => {
    const out: { label: string; ok: boolean; detail: string }[] = []
    const { signatureValid, boundToSigner } = props.attestation
    if (signatureValid !== undefined) {
        out.push({
            label: 'Attestation signature',
            ok: signatureValid,
            detail: signatureValid
                ? 'The JWT was signed with the key of the certificate below.'
                : 'The JWT signature did not verify: the attested key cannot be relied upon.',
        })
    }
    if (boundToSigner !== undefined) {
        out.push({
            label: 'Bound to the signer',
            ok: boundToSigner,
            detail: boundToSigner
                ? 'The attested key is the one that signed the microblock holding this attestation.'
                : 'The attested key is not the one that signed the microblock holding this attestation.',
        })
    }
    return out
})
</script>
