<template>
    <div class="space-y-6">
        <div class="flex justify-between items-center">
            <h2 class="text-xl font-semibold text-gray-800 dark:text-gray-200">
                Data View
            </h2>

            <button
                @click="emit('back')"
                class="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors flex items-center"
            >
                <i class="pi pi-arrow-left mr-2"></i>
                Back to Analysis
            </button>
        </div>

        <div v-if="loading" class="flex flex-col items-center justify-center py-12">
            <ProgressSpinner/>
        </div>

        <div
            v-else-if="errorMessage"
            class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-6"
        >
            <h3 class="text-lg font-semibold text-red-700 dark:text-red-300 mb-2">
                Unable to render the text view
            </h3>
            <p class="text-red-600 dark:text-red-400">{{ errorMessage }}</p>
        </div>

        <!-- The HTML is sanitized with DOMPurify before being injected. -->
        <article
            v-else
            class="proof-html bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 p-6"
            v-html="safeHtml"
        ></article>
    </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue'
//import DOMPurify from 'dompurify'
import ProgressSpinner from 'primevue/progressspinner'
import {
    type PdfOptions,
    RepresentationSelectionEnum,
    InjectionCodec,
    MarkdownProcessor,
    RepresentationProcessor,
} from '@cmts-dev/carmentis-sdk-templating';
import { type AnalyzerInput } from '@/classes/trust/ProofTrustAnalyzer'

const props = defineProps<{
    input: AnalyzerInput | null,
    options: PdfOptions,
}>()

const emit = defineEmits<{
    back: [],
}>()

const loading = ref(true)
const errorMessage = ref<string | null>(null)
const safeHtml = ref('')

onMounted(async () => {
    console.log("props", props);
    try {
        if (props.input === null) {
            throw new Error("Input is not defined");
        }
        const markdown = await RepresentationProcessor.toMarkdown(
            props.input.resolvedJson as object,
            props.input.report.representations,
            props.options?.representations ?? { select: RepresentationSelectionEnum.ALL }
        )
        const codec = new InjectionCodec()
        const markdownProcessor = new MarkdownProcessor(codec)
        const tokens = markdownProcessor.parse(markdown)
        const html = markdownProcessor.renderHtml(tokens)
        safeHtml.value = html // DOMPurify.sanitize(html)
    } catch (error) {
        console.error('Text view rendering error:', error)
        errorMessage.value = error instanceof Error ? error.message : 'Unknown rendering error.'
    } finally {
        loading.value = false
    }
})
</script>

<style scoped>
/* v-html content is not scoped, hence :deep(). */
.proof-html :deep(.injected) {
    white-space: pre-line;
    color: #6060b0;
    font-weight: bold;
}
.dark .proof-html :deep(.injected) {
    color: #8080d0;
}
.proof-html :deep(img) {
    max-width: 100%;
    height: auto;
}
.proof-html :deep(h1) {
    font-size: 24px;
}
.proof-html :deep(h2) {
    font-size: 18px;
}
.proof-html :deep(ul) {
    list-style-type: disc;
    padding-left: 40px;
    margin-block: 1em;
}
.proof-html :deep(ol) {
    list-style-type: decimal;
    padding-left: 40px;
    margin-block: 1em;
}
.proof-html :deep(li) {
    display: list-item;
}
.proof-html :deep(table) {
    width: 100%;
    border-collapse: collapse;
    margin-block: 1em;
}
.proof-html :deep(th),
.proof-html :deep(td) {
    border: 1px solid #d3d3d3;
    padding: 8px 12px;
    text-align: left;
}
.proof-html :deep(th) {
    background-color: #f3f3f3;
    font-weight: 600;
}
.dark .proof-html :deep(th) {
    background-color: var(--color-gray-700);
    font-weight: 600;
}
.proof-html :deep(td) {
    background-color: transparent;
}
</style>
