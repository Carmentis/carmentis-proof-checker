<template>
    <div v-if="loading" class="flex flex-col items-center justify-center py-12">
        <ProgressSpinner/>
        <p class="text-lg text-gray-700 dark:text-gray-300 mt-4">Verifying proof...</p>
    </div>

    <div
        v-else-if="errorMessage"
        class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-6 my-6"
    >
        <div class="flex items-center mb-4">
            <i class="pi pi-exclamation-circle text-red-600 dark:text-red-400 text-2xl mr-3"></i>
            <h3 class="text-lg font-semibold text-red-700 dark:text-red-300">Proof Verification Failed</h3>
        </div>
        <p class="text-red-600 dark:text-red-400 mb-4">
            {{ errorMessage }}
        </p>
        <button
            @click="emit('reset')"
            class="px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 transition-colors"
        >
            Try Another Proof
        </button>
    </div>

    <div v-else-if="report" class="space-y-6">
        <div v-show="view === 'analysis'" class="space-y-6">
            <div class="flex justify-between items-center">
                <h2 class="text-xl font-semibold text-gray-800 dark:text-gray-200">
                    Proof Details
                </h2>

                <div class="flex gap-2">
                    <button
                        @click="view = 'html'"
                        class="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors flex items-center"
                    >
                        <i class="pi pi-eye mr-2"></i>
                        See the Data
                    </button>

                    <button
                        @click="emit('reset')"
                        class="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors flex items-center"
                    >
                        <i class="pi pi-refresh mr-2"></i>
                        Verify Another Proof
                    </button>
                </div>
            </div>

            <TrustSummary :report="report" :exported-at="exportedAt" :chain-id="chainId" />
            <TrustFailures v-if="report.unresolved.length || report.mismatches.length || report.counts.failed" :report="report" />

            <div
                class="grid grid-cols-1 gap-6 lg:grid-cols-[var(--parties-width)_1.25rem_minmax(0,1fr)] lg:items-start lg:gap-0"
                :class="{ 'select-none': panel.dragging.value }"
                :style="{ '--parties-width': `${panel.width.value}px` }"
            >
                <div class="lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto lg:pr-1">
                    <PartiesPanel :parties="report.parties" />
                </div>
                <!-- Drag to resize the parties column; arrow keys work too, double-click resets. -->
                <div
                    class="group hidden cursor-col-resize touch-none justify-center self-stretch lg:flex"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize the parties panel"
                    tabindex="0"
                    :aria-valuenow="panel.width.value"
                    :aria-valuemin="panel.min"
                    :aria-valuemax="panel.max"
                    v-on="panel.handlers"
                    @dblclick="panel.reset()"
                >
                    <span
                        class="my-2 w-1 rounded-full bg-transparent transition-colors group-hover:bg-gray-300 group-focus-visible:bg-blue-500 motion-reduce:transition-none dark:group-hover:bg-gray-600"
                        :class="{ 'bg-blue-500! dark:bg-blue-400!': panel.dragging.value }"
                    ></span>
                </div>
                <section
                    class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700"
                    aria-labelledby="resolved-data"
                >
                    <div class="p-6">
                        <h3 id="resolved-data" class="text-lg font-semibold tracking-tight text-gray-900 dark:text-gray-100">
                            Resolved data
                        </h3>
                        <p class="mt-1 mb-4 max-w-prose text-sm leading-relaxed text-gray-600 dark:text-gray-400">
                            Each block shows where its content comes from and how far it can be trusted. Select a label to see why.
                        </p>
                        <TrustedNode :node="report.root" />
                    </div>
                </section>
            </div>
        </div>
        <ResolutionProofHtmlViewer
            v-if="view === 'html'"
            :input="analyzerInput"
            :options="options"
            @back="view = 'analysis'"
        />
    </div>
</template>

<script setup lang="ts">
import {ref, shallowRef, onMounted} from 'vue'
import {
    ProviderFactory,
    ResolutionProofWrapper,
    Resolver,
} from '@cmts-dev/carmentis-sdk-core'
import { type PdfOptions } from '@cmts-dev/carmentis-sdk-templating'
import ProgressSpinner from 'primevue/progressspinner'
import { Network } from '@/classes/Network.ts'
import { ProofCheckerResolverHydrator } from '@/classes/ProofCheckerResolverHydrator'
import { analyzeProof, type AnalyzerInput } from '@/classes/trust/ProofTrustAnalyzer'
import type { TrustReport } from '@/classes/trust/types'
import TrustSummary from './resolution/TrustSummary.vue'
import TrustFailures from './resolution/TrustFailures.vue'
import TrustedNode from './resolution/TrustedNode.vue'
import ResolutionProofHtmlViewer from './ResolutionProofHtmlViewer.vue'
import { useResizablePanel } from '@/composables/useResizablePanel'
import PartiesPanel from './resolution/PartiesPanel.vue'
import { provideFocusedCard, providePartyNames, provideMismatches, provideSelectedParty, provideVbIdentities } from './resolution/partyContext'

const props = defineProps<{
    proof: ResolutionProofWrapper,
    options: PdfOptions,
}>()

const emit = defineEmits<{
    reset: [],
}>()

const view = ref<'analysis' | 'html'>('analysis')
const analyzerInput = shallowRef<AnalyzerInput | null>(null)

provideSelectedParty()
const vbIdentities = provideVbIdentities()
const partyNames = providePartyNames()
provideFocusedCard()
const mismatchHighlights = provideMismatches()

const panel = useResizablePanel({ storageKey: 'parties-panel-width', initial: 320, min: 240, max: 640 })

const loading = ref(true)
const errorMessage = ref<string | null>(null)
const explorerUrl = ref("")
const report = ref<TrustReport | null>(null)

const exportedAt = ref('')
const chainId = ref('')

onMounted(async () => {
    try {
        chainId.value = props.proof.getChainId();
        const nodeEndpoint = Network.getNodeEndpoint(chainId.value);
        const provider = ProviderFactory.createInMemoryProviderWithExternalProvider(
            nodeEndpoint,
        );

        explorerUrl.value = Network.getExplorerUrl(chainId.value);
        exportedAt.value = props.proof.getDate().toLocaleString();

        const proof = props.proof.getObject().proof;
        const checkerResolverHydrator = new ProofCheckerResolverHydrator(provider, proof.proofs);
        const checkerResolver = new Resolver(provider, checkerResolverHydrator);
        const checkerResolvedJson = await checkerResolver.resolveFromOutput(proof);
        const input: AnalyzerInput = {
            linkedJson: proof.linkedJson,
            resolvedJson: checkerResolvedJson,
            claimedResolvedJson: proof.resolvedJson,
            report: checkerResolver.getReport(),
            hydrated: checkerResolverHydrator.hydrated,
            provider,
        };
        analyzerInput.value = input;
        const analyzed = await analyzeProof(input);
        vbIdentities.value = analyzed.vbIdentities;
        mismatchHighlights.set(analyzed.mismatches);
        partyNames.value = Object.fromEntries(
            analyzed.parties.flatMap((party) => (party.name ? [[party.id, party.name]] : [])),
        );
        report.value = analyzed;
    } catch (error) {
        console.error('Proof verification error:', error);
        errorMessage.value =
            error instanceof Error
                ? error.message
                : 'Unable to verify the proof. The proof might be invalid or corrupted.';
    } finally {
        loading.value = false;
    }
})
</script>
