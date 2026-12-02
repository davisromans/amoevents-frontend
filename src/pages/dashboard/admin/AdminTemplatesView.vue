<template>
  <PageShell title="Card templates library">
    <template #actions>
      <button class="btn-primary" :disabled="psdImport.active || aiDraft.submitting" @click="aiDraftOpen = true">
        <SparklesIcon class="w-4 h-4" /> Generate with AI
      </button>
      <button class="btn-secondary" :disabled="psdImport.active || creatingBlank" @click="createBlank">
        <PlusIcon class="w-4 h-4" /> New from scratch
      </button>
      <button class="btn-secondary" :disabled="psdImport.active" @click="psdInput?.click()">
        <SparklesIcon class="w-4 h-4" /> Import PSD
      </button>
      <input ref="psdInput" type="file" accept=".psd" class="hidden" @change="importPsd" />
      <button class="btn-primary" @click="uploaderOpen = true">
        <ArrowUpTrayIcon class="w-4 h-4" /> Upload template
      </button>
    </template>

    <!-- PSD import progress — visible stage + percentage + byte counter so
         a slow upload doesn't just look like a stalled spinner. Lives in a
         Pinia store (not this component's own state), so it keeps running
         and stays visible even after navigating away and back — a 2-hour
         upload shouldn't require staying on this exact page. -->
    <div v-if="psdImport.active" class="surface-card p-4 mb-4">
      <div class="flex items-center justify-between mb-2">
        <p class="text-sm font-bold text-surface-charcoal dark:text-surface-bone">{{ psdImport.stage }}</p>
        <p class="text-xs font-mono text-surface-slate dark:text-surface-ash">{{ psdImport.progress }}%</p>
      </div>
      <div class="h-2 rounded-full surface-inset overflow-hidden mb-2">
        <div class="h-full bg-gradient-gold transition-all duration-300" :style="{ width: psdImport.progress + '%' }" />
      </div>
      <p v-if="psdImport.bytesText" class="text-2xs text-surface-slate dark:text-surface-ash font-mono">{{ psdImport.bytesText }}</p>
    </div>

    <!-- Import completed while the admin was on another page — offer to
         open it rather than silently redirecting them mid-work. -->
    <div v-if="psdImport.completedTemplate" class="surface-card p-4 mb-4 border-l-4 border-green-500">
      <div class="flex items-center justify-between gap-3">
        <p class="text-sm font-bold text-surface-charcoal dark:text-surface-bone">
          "{{ psdImport.completedTemplate.name }}" imported and ready to edit.
        </p>
        <div class="flex gap-1.5 shrink-0">
          <button class="btn-primary !text-xs !py-1.5 !px-3" @click="openImportedTemplate">Open in Studio</button>
          <button class="btn-ghost !p-1.5" title="Dismiss" @click="psdImport.dismissCompleted()">
            <XMarkIcon class="w-4 h-4" />
          </button>
        </div>
      </div>
      <details v-if="psdImport.completedTemplate.importWarnings?.length" class="mt-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 p-3">
        <summary class="text-xs font-bold text-amber-800 dark:text-amber-300 cursor-pointer">
          {{ psdImport.completedTemplate.importWarnings.length }} fidelity note{{ psdImport.completedTemplate.importWarnings.length === 1 ? '' : 's' }} — review before publishing
        </summary>
        <ul class="mt-2 space-y-1 text-2xs text-amber-900 dark:text-amber-200">
          <li v-for="(warning, index) in uniqueImportWarnings" :key="`${warning.code}-${index}`">
            <strong v-if="warning.layer">{{ warning.layer }}:</strong> {{ warning.message }}
          </li>
        </ul>
      </details>
    </div>

    <!-- Import error — persistent card (not a toast that vanishes) so a
         slow-connection failure is actually diagnosable. -->
    <div v-if="psdImport.error" class="surface-card p-4 mb-4 border-l-4 border-red-500">
      <div class="flex items-start justify-between gap-3">
        <div class="flex-1">
          <p class="text-sm font-bold text-red-600 dark:text-red-400 mb-1">PSD import failed</p>
          <p class="text-xs text-surface-charcoal dark:text-surface-bone break-words">{{ psdImport.error }}</p>
          <p v-if="psdImport.errorHint" class="text-2xs text-surface-slate dark:text-surface-ash mt-2">{{ psdImport.errorHint }}</p>
        </div>
        <button class="btn-ghost !p-1.5 shrink-0" title="Dismiss" @click="psdImport.dismissError()">
          <XMarkIcon class="w-4 h-4" />
        </button>
      </div>
    </div>

    <div v-if="trackedAiJobs.length" class="surface-card p-4 mb-4 border-l-4" :class="activeAiJobs.length ? 'border-brand-gold' : 'border-amber-400'">
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p class="text-sm font-bold text-surface-charcoal dark:text-surface-bone">AI template jobs</p>
          <p class="text-xs text-surface-slate dark:text-surface-ash">Running jobs remain visible here. Saved artwork is retained, so resume never repeats completed paid generation.</p>
        </div>
        <button class="btn-ghost !text-xs shrink-0" @click="refreshAiJobs">Refresh</button>
      </div>
      <div class="mt-3 space-y-2">
        <div v-for="job in trackedAiJobs" :key="job.id" class="rounded-xl surface-inset p-3">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div class="min-w-0">
            <p class="truncate text-sm font-semibold text-surface-charcoal dark:text-surface-bone">{{ templateName(job.templateId) }}</p>
            <p class="text-2xs text-surface-slate dark:text-surface-ash">{{ job.assetCount || 0 }} artwork asset{{ job.assetCount === 1 ? '' : 's' }} retained · {{ job.stage || 'Paused' }}</p>
          </div>
          <button v-if="job.resumable" class="btn-secondary !text-xs shrink-0" :disabled="resumingJobId === job.id" @click="resumeSavedAiDraft(job)">
            {{ resumingJobId === job.id ? 'Resuming…' : 'Resume job' }}
          </button>
          <span v-else class="chip-success !text-2xs shrink-0">{{ Number(job.progress) || 0 }}% · working</span>
          </div>
          <div v-if="['queued', 'processing'].includes(job.status)" class="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-mist dark:bg-surface-fog">
            <div class="h-full bg-gradient-gold transition-all duration-300" :style="{ width: `${Math.max(4, Number(job.progress) || 0)}%` }" />
          </div>
        </div>
      </div>
    </div>

    <!-- Search & filter (Batch 24) — built to hold up at a library of hundreds -->
    <div v-if="!loading && items.length" class="flex flex-col sm:flex-row gap-2 mb-4">
      <div class="relative flex-1 max-w-md">
        <MagnifyingGlassIcon class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-surface-slate" />
        <input v-model="search" type="search" placeholder="Search templates by name…" class="field-input !pl-9 w-full" />
      </div>
      <select v-model="categoryFilter" class="field-input sm:w-44">
        <option value="">All categories</option>
        <option v-for="c in CATEGORIES.filter(x => x.value)" :key="c.value" :value="c.value">{{ c.label }}</option>
      </select>
      <div class="flex gap-1 p-1 rounded-xl surface-inset">
        <button v-for="t in TYPE_FILTERS" :key="t.value"
                class="px-3 py-1.5 rounded-lg text-sm font-bold whitespace-nowrap"
                :class="typeFilter === t.value ? 'bg-surface-ivory dark:bg-surface-coal shadow-elev-1' : 'text-surface-slate dark:text-surface-ash'"
                @click="typeFilter = t.value">
          {{ t.label }}
        </button>
      </div>
    </div>

    <div v-if="loading" class="flex justify-center py-10"><LoadingSpinner /></div>

    <div v-else-if="!items.length" class="surface-inset p-8 text-center">
      <p class="text-subtext">No templates yet.</p>
    </div>

    <div v-else-if="!filtered.length" class="surface-inset p-8 text-center">
      <p class="text-subtext">No templates match your filters.</p>
    </div>

    <div v-else class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
      <div v-for="tpl in filtered" :key="tpl._id" class="surface-card p-2 animate-slide-up">
        <div class="aspect-[3/4] rounded-lg overflow-hidden bg-surface-mist dark:bg-surface-fog mb-2">
          <img :src="tpl.imageUrl" alt="" class="w-full h-full object-cover" />
        </div>
        <input v-model="tpl.name" class="w-full bg-transparent text-heading outline-none mb-1" @change="save(tpl)" />
        <select v-model="tpl.category" class="field-input !py-1 !text-xs mb-1" @change="save(tpl)">
          <option v-for="c in CATEGORIES" :key="c.value" :value="c.value">{{ c.label }}</option>
        </select>
        <label class="flex items-center gap-1.5 text-xs">
          <input type="checkbox" :checked="tpl.isActive" class="accent-brand-gold w-3.5 h-3.5"
                 @change="tpl.isActive = $event.target.checked; save(tpl)" />
          <span class="text-surface-charcoal dark:text-surface-bone">Active</span>
        </label>
        <label class="flex items-center gap-1.5 text-xs mt-1">
          <input type="checkbox" :checked="tpl.isPublic" class="accent-brand-gold w-3.5 h-3.5"
                 @change="tpl.isPublic = $event.target.checked; save(tpl)" />
          <span class="text-surface-charcoal dark:text-surface-bone">Public to tenants</span>
        </label>
        <span v-if="tpl.sourceType === 'document'" class="chip-success !text-2xs mt-1 inline-block">Editable</span>
        <div class="flex gap-1.5 mt-2">
          <button v-if="tpl.sourceType === 'document'" class="btn-ghost !text-xs !py-1 !px-2 flex-1"
                  @click="openStudio(tpl._id)">
            <PencilSquareIcon class="w-3 h-3" /> Edit
          </button>
          <button class="btn-danger !text-xs !py-1 !px-2 flex-1" @click="remove(tpl)">
            <TrashIcon class="w-3 h-3" /> Delete
          </button>
        </div>
      </div>
    </div>

    <AppModal v-model="uploaderOpen" title="Upload card template" :maxWidth="480">
      <div class="space-y-3">
        <AppInput v-model="draft.name" label="Name" placeholder="e.g. Gold Wedding Elegant" />
        <div>
          <label class="field-label">Category</label>
          <select v-model="draft.category" class="field-input">
            <option v-for="c in CATEGORIES.filter(x => x.value)" :key="c.value" :value="c.value">{{ c.label }}</option>
          </select>
        </div>
        <label class="block">
          <span class="field-label">Image *</span>
          <input type="file" accept=".png,.jpg,.jpeg,.webp" @change="draft.file = $event.target.files[0]" />
          <span class="field-help">PNG · JPG · WEBP up to 25 MB. Portrait 3:4 recommended.</span>
        </label>
        <div class="flex justify-end gap-2 pt-2">
          <button class="btn-ghost" @click="uploaderOpen = false">Cancel</button>
          <AppButton :loading="uploading" @click="upload">Upload</AppButton>
        </div>
      </div>
    </AppModal>

    <AppModal v-model="aiDraftOpen" title="Generate editable AI template" :maxWidth="620">
      <form class="space-y-4" @submit.prevent="createAiDraft">
        <div v-if="!aiDraft.submitting" class="rounded-xl border border-brand-gold/25 bg-brand-gold/5 p-3 text-xs leading-relaxed text-surface-slate dark:text-surface-ash">
          Upload a licensed reference. AmoEvents will create an original, editable draft: text and simple geometry become layers; photos and decorative artwork become separate generated assets.
        </div>

        <template v-if="!aiDraft.submitting">
          <div v-if="aiDraft.resumeJobId" class="rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-sm text-surface-charcoal dark:text-surface-bone">
            <p class="font-bold">Generation paused safely</p>
            <p class="mt-1 text-xs text-surface-slate dark:text-surface-ash">{{ aiDraft.resumeAssetCount }} generated artwork asset{{ aiDraft.resumeAssetCount === 1 ? '' : 's' }} are retained. Resume continues from the saved checkpoint; it does not upload or generate them again.</p>
            <button type="button" class="btn-secondary mt-3" @click="resumeAiDraft">Resume from checkpoint</button>
          </div>
          <label class="block">
            <span class="field-label">Reference image *</span>
            <input ref="aiReferenceInput" type="file" accept="image/png,image/jpeg,image/webp" class="block w-full text-sm" @change="setAiReference" />
            <span class="field-help">PNG, JPG, or WEBP. The original image is used only as a structural reference.</span>
          </label>

          <div v-if="aiDraft.file" class="flex items-center gap-3 rounded-xl surface-inset p-2.5">
            <img :src="aiDraft.previewUrl" alt="Reference preview" class="h-14 w-14 rounded-lg object-cover" />
            <div class="min-w-0">
              <p class="truncate text-sm font-bold text-surface-charcoal dark:text-surface-bone">{{ aiDraft.file.name }}</p>
              <p class="text-2xs text-surface-slate dark:text-surface-ash">{{ aiReferenceDetails }}</p>
            </div>
          </div>

          <div class="grid gap-3 sm:grid-cols-2">
            <AppInput v-model="aiDraft.projectName" label="Project name *" placeholder="e.g. Emerald floral wedding" />
            <div>
              <label class="field-label">Category</label>
              <select v-model="aiDraft.category" class="field-input">
                <option v-for="c in CATEGORIES.filter(x => x.value)" :key="c.value" :value="c.value">{{ c.label }}</option>
              </select>
            </div>
          </div>

          <div>
            <label class="field-label">Target long edge</label>
            <select v-model.number="aiDraft.targetLongEdge" class="field-input">
              <option :value="2048">2048 px — recommended</option>
              <option :value="2560">2560 px — high detail</option>
              <option :value="3000">3000 px — print-oriented</option>
            </select>
            <p class="field-help">The reference aspect ratio is retained; the longest canvas edge is scaled to this size.</p>
          </div>

          <div>
            <label class="field-label">Colour palette</label>
            <input v-model="aiDraft.palette" class="field-input" placeholder="e.g. emerald #03492F, ivory, gold" />
            <p class="field-help">Optional. Give colours or a direction; the draft keeps editable solid/gradient colours where possible.</p>
          </div>

          <div>
            <label class="field-label">Design instructions</label>
            <textarea v-model="aiDraft.instructions" rows="4" class="field-input resize-y" placeholder="Keep the layout elegant, use original floral PNG assets, make the couple image a new generated African couple, and bind guest name, event date, venue, family name and QR code." />
          </div>

          <label class="flex items-start gap-2.5 rounded-xl surface-inset p-3 text-sm text-surface-charcoal dark:text-surface-bone cursor-pointer">
            <input v-model="aiDraft.rightsConfirmed" type="checkbox" class="mt-0.5 h-4 w-4 accent-brand-gold" />
            <span>I own this reference or have permission to use it. Generate original people, photos, and decorative artwork rather than copying people or distinctive artwork from it.</span>
          </label>
        </template>

        <div v-else class="space-y-4 py-4">
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-gold/15 text-brand-gold">
              <SparklesIcon class="h-5 w-5 animate-pulse" />
            </div>
            <div>
              <p class="font-bold text-surface-charcoal dark:text-surface-bone">{{ aiDraft.stage }}</p>
              <p class="text-xs text-surface-slate dark:text-surface-ash">{{ aiDraft.detail }}</p>
            </div>
          </div>
          <div class="h-2 overflow-hidden rounded-full surface-inset">
            <div class="h-full bg-gradient-gold transition-all duration-300" :style="{ width: `${aiDraft.progress}%` }" />
          </div>
          <p class="text-center text-xs text-surface-slate dark:text-surface-ash">Keep this window open while the editable project is prepared.</p>
        </div>

        <div class="flex justify-end gap-2 pt-1">
          <button type="button" class="btn-ghost" :disabled="aiDraft.submitting" @click="aiDraftOpen = false">Cancel</button>
          <AppButton v-if="!aiDraft.submitting" type="submit">Create editable draft</AppButton>
        </div>
      </form>
    </AppModal>
  </PageShell>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { askConfirm } from '@/composables/useConfirm';
import { ArrowUpTrayIcon, TrashIcon, SparklesIcon, PencilSquareIcon, MagnifyingGlassIcon, PlusIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import * as api from '@/services/cardTemplates.service';
import { apiErrorMessage } from '@/services/http';
import { useToast } from '@/composables/useToast';
import { usePsdImportStore } from '@/stores/psdImport';
import AppInput from '@/components/common/AppInput.vue';
import AppButton from '@/components/common/AppButton.vue';
import AppModal from '@/components/common/AppModal.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import PageShell from '@/components/shell/PageShell.vue';

const CATEGORIES = [
  { value: '', label: 'All' },
  { value: 'wedding', label: 'Wedding' },
  { value: 'send_off', label: 'Send-off' },
  { value: 'kitchen_party', label: 'Kitchen party' },
  { value: 'birthday', label: 'Birthday' },
  { value: 'graduation', label: 'Graduation' },
  { value: 'other', label: 'Other' },
];

const toast = useToast();
const items = ref([]);
const aiJobs = ref([]);
const resumingJobId = ref('');
const loading = ref(true);
const uploaderOpen = ref(false);
const uploading = ref(false);
const draft = reactive({ name: '', category: 'wedding', file: null });
const aiDraftOpen = ref(false);
const aiReferenceInput = ref(null);
const aiDraft = reactive({
  file: null,
  previewUrl: '',
  projectName: '',
  category: 'wedding',
  targetLongEdge: 2048,
  palette: '',
  instructions: '',
  rightsConfirmed: false,
  resumeJobId: '',
  resumeAssetCount: 0,
  submitting: false,
  progress: 0,
  stage: 'Preparing your editable project',
  detail: '',
});
const psdInput = ref(null);
const psdImport = usePsdImportStore();
const creatingBlank = ref(false);
const uniqueImportWarnings = computed(() => {
  const seen = new Set();
  return (psdImport.completedTemplate?.importWarnings || []).filter((warning) => {
    const key = `${warning.layer || ''}|${warning.code || ''}|${warning.message || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
});
const aiReferenceDetails = computed(() => {
  if (!aiDraft.file) return '';
  const mb = (aiDraft.file.size / (1024 * 1024)).toFixed(aiDraft.file.size >= 1024 * 1024 ? 1 : 2);
  return `${aiDraft.file.type.replace('image/', '').toUpperCase()} · ${mb} MB`;
});

// The import runs in the store, independent of this component's own
// lifecycle — this just reacts to it finishing while the admin may be on
// a completely different page (or back on this one).
watch(() => psdImport.completedTemplate, (tpl) => {
  if (!tpl) return;
  refresh();
  const fm = tpl.fontMatch;
  if (fm?.unmatched?.length) {
    toast.error(`Imported "${tpl.name}", but couldn't find a matching font for: ${fm.unmatched.join(', ')} — upload it manually from the font picker.`);
  } else if (fm?.matched?.length) {
    toast.success(`Imported "${tpl.name}" — matched ${fm.matched.length} font${fm.matched.length > 1 ? 's' : ''} automatically.`);
  } else {
    toast.success(`Imported "${tpl.name}"`);
  }
});

const search = ref('');
const categoryFilter = ref('');
const typeFilter = ref('');
const TYPE_FILTERS = [
  { value: '', label: 'All' },
  { value: 'document', label: 'Editable' },
  { value: 'flat_image', label: 'Legacy image' },
];
const filtered = computed(() => items.value.filter((t) => {
  if (search.value && !t.name.toLowerCase().includes(search.value.toLowerCase())) return false;
  if (categoryFilter.value && t.category !== categoryFilter.value) return false;
  if (typeFilter.value && t.sourceType !== typeFilter.value) return false;
  return true;
}));
const activeAiJobs = computed(() => aiJobs.value.filter((job) => ['queued', 'processing'].includes(job.status)));
const trackedAiJobs = computed(() => aiJobs.value.filter((job) => job.resumable || ['queued', 'processing'].includes(job.status)));

function templateName(templateId) {
  return items.value.find((template) => template._id === templateId)?.name || 'Editable AI template';
}

function countEditableLayers(layers) {
  return (layers || []).reduce((count, layer) => {
    // A folder by itself is not visible content.  Count only renderable leaf
    // layers so an empty set of generated groups cannot pass this guard.
    if (Array.isArray(layer?.children)) return count + countEditableLayers(layer.children);
    return count + 1;
  }, 0);
}

function editableDocumentFor(template) {
  const pages = Array.isArray(template?.pages) && template.pages.length
    ? template.pages
    : [{ document: template?.document }];
  return pages.some((page) => countEditableLayers(page?.document?.layers) > 0);
}

const pause = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

// A job reaching "completed" means the worker has finished its task, not
// necessarily that a browser which immediately follows it has observed the
// committed document.  Verify the actual document before opening Studio so
// users never land in an empty Untitled canvas and believe generation worked.
async function waitForPublishedAiTemplate(templateId, { timeoutMs = 45_000 } = {}) {
  const started = Date.now();
  let lastTemplate = null;
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const template = await api.adminGet(templateId, { fresh: true });
      lastTemplate = template;
      if (template?.sourceType === 'document' && editableDocumentFor(template)) return template;
    } catch (error) {
      lastError = error;
    }
    await pause(1000);
  }
  if (lastError) throw lastError;
  const receivedName = lastTemplate?.name ? ` “${lastTemplate.name}”` : '';
  throw new Error(`The editable layers for${receivedName} are not published yet. The job has been kept in the library; do not open a blank Studio.`);
}

async function refresh() {
  loading.value = true;
  try {
    const [templates, jobs] = await Promise.all([api.adminList(), api.adminListAiDraftJobs()]);
    items.value = templates;
    aiJobs.value = Array.isArray(jobs) ? jobs : [];
  }
  catch (err) { toast.error(apiErrorMessage(err)); }
  finally { loading.value = false; }
}

async function refreshAiJobs() {
  try {
    const jobs = await api.adminListAiDraftJobs();
    aiJobs.value = Array.isArray(jobs) ? jobs : [];
  } catch (err) { toast.error(apiErrorMessage(err)); }
}

async function upload() {
  if (!draft.file || !draft.name) { toast.error('Name and file required'); return; }
  uploading.value = true;
  try {
    await api.adminUpload(draft.file, { name: draft.name, category: draft.category });
    toast.success('Template uploaded');
    uploaderOpen.value = false;
    draft.name = ''; draft.category = 'wedding'; draft.file = null;
    await refresh();
  } catch (err) { toast.error(apiErrorMessage(err)); }
  finally { uploading.value = false; }
}

function setAiReference(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  if (aiDraft.previewUrl) URL.revokeObjectURL(aiDraft.previewUrl);
  aiDraft.file = file;
  aiDraft.previewUrl = URL.createObjectURL(file);
  if (!aiDraft.projectName) aiDraft.projectName = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
}

function resetAiDraft() {
  if (aiDraft.previewUrl) URL.revokeObjectURL(aiDraft.previewUrl);
  Object.assign(aiDraft, {
    file: null, previewUrl: '', projectName: '', category: 'wedding', targetLongEdge: 2048,
    palette: '', instructions: '', rightsConfirmed: false, resumeJobId: '', resumeAssetCount: 0, submitting: false, progress: 0,
    stage: 'Preparing your editable project', detail: '',
  });
  if (aiReferenceInput.value) aiReferenceInput.value.value = '';
}

async function createAiDraft() {
  let startedJobId = '';
  if (!aiDraft.file || !aiDraft.projectName.trim()) {
    toast.error('A reference image and project name are required.');
    return;
  }
  if (!aiDraft.rightsConfirmed) {
    toast.error('Confirm that you have the right to use this reference first.');
    return;
  }
  aiDraft.submitting = true;
  aiDraft.progress = 3;
  aiDraft.stage = 'Uploading reference image';
  aiDraft.detail = 'Sending your brief securely to the template generator…';
  try {
    const result = await api.adminCreateAiDraft(aiDraft.file, {
      name: aiDraft.projectName.trim(),
      projectName: aiDraft.projectName.trim(),
      category: aiDraft.category,
      targetLongEdge: aiDraft.targetLongEdge,
      palette: aiDraft.palette.trim(),
      instructions: aiDraft.instructions.trim(),
      rightsConfirmed: true,
      generateOriginalArtwork: true,
    }, {
      onUploadProgress: ({ loaded, total }) => {
        if (!total) return;
        aiDraft.progress = Math.min(45, Math.max(3, Math.round((loaded / total) * 45)));
      },
    });
    const template = result?.template || result?.data?.template || result?.draft || result?.data?.draft || result;
    const templateId = template?._id || template?.id || result?.templateId || result?.draftId || result?.data?.templateId || result?.data?.draftId;
    if (!templateId) throw new Error('The generator did not return an editable template ID.');
    const jobId = result?.jobId || result?.data?.jobId;
    startedJobId = jobId || '';
    if (jobId) {
      aiDraft.stage = 'Starting editable reconstruction';
      aiDraft.detail = 'Analyzing text, shapes, groups and artwork…';
      await api.waitForAiDraftJob(jobId, {
        onProgress: (job) => {
          aiDraft.progress = Math.max(45, Math.min(99, 45 + Math.round((Number(job.progress) || 0) * 0.54)));
          aiDraft.stage = job.stage || 'Preparing editable layers';
          aiDraft.detail = job.assetCount ? `${job.assetCount} generated artwork asset${job.assetCount === 1 ? '' : 's'} ready.` : 'Checking the layer plan…';
        },
      });
    }
    aiDraft.progress = 100;
    aiDraft.stage = 'Opening editable project';
    aiDraft.detail = 'Text, shapes, groups and generated artwork are ready.';
    // Do not open the Studio merely because the job endpoint says completed.
    // The route must receive a non-empty, persisted editable document first.
    await waitForPublishedAiTemplate(templateId);
    await refresh();
    openStudio(templateId, { forceCloud: true });
    aiDraftOpen.value = false;
    resetAiDraft();
  } catch (err) {
    if (startedJobId) {
      const job = await api.adminGetAiDraftJob(startedJobId).catch(() => null);
      if (job?.resumable) {
        aiDraft.resumeJobId = startedJobId;
        aiDraft.resumeAssetCount = Number(job.assetCount) || 0;
      }
    }
    toast.error(apiErrorMessage(err));
    aiDraft.submitting = false;
    aiDraft.progress = 0;
    aiDraft.stage = 'Preparing your editable project';
    aiDraft.detail = '';
  }
}

async function resumeAiDraft() {
  if (!aiDraft.resumeJobId) return;
  aiDraft.submitting = true;
  aiDraft.progress = 45;
  aiDraft.stage = 'Resuming saved checkpoint';
  aiDraft.detail = `${aiDraft.resumeAssetCount} artwork asset${aiDraft.resumeAssetCount === 1 ? '' : 's'} retained; no duplicate generation.`;
  try {
    const jobId = aiDraft.resumeJobId;
    const resumed = await api.adminResumeAiDraftJob(jobId);
    await api.waitForAiDraftJob(jobId, {
      onProgress: (job) => {
        aiDraft.progress = Math.max(45, Math.min(99, 45 + Math.round((Number(job.progress) || 0) * 0.54)));
        aiDraft.stage = job.stage || 'Preparing editable layers';
        aiDraft.detail = job.assetCount ? `${job.assetCount} generated artwork asset${job.assetCount === 1 ? '' : 's'} retained.` : 'Checking the layer plan…';
      },
    });
    if (!resumed.templateId) throw new Error('The resumed job did not return its template.');
    await waitForPublishedAiTemplate(resumed.templateId);
    await refresh();
    openStudio(resumed.templateId, { forceCloud: true });
    aiDraftOpen.value = false;
    resetAiDraft();
  } catch (err) {
    const job = await api.adminGetAiDraftJob(aiDraft.resumeJobId).catch(() => null);
    aiDraft.resumeAssetCount = Number(job?.assetCount) || aiDraft.resumeAssetCount;
    toast.error(apiErrorMessage(err));
    aiDraft.submitting = false;
  }
}

async function resumeSavedAiDraft(job) {
  if (!job?.id) return;
  resumingJobId.value = job.id;
  try {
    const resumed = await api.adminResumeAiDraftJob(job.id);
    aiJobs.value = aiJobs.value.map((current) => current.id === job.id ? { ...current, ...resumed, resumable: false, stage: 'Resuming saved checkpoint…', progress: Math.max(5, Number(current.progress) || 0) } : current);
    toast.success('Resuming from saved artwork…');
    await api.waitForAiDraftJob(job.id, {
      onProgress: async (next) => {
        aiJobs.value = aiJobs.value.map((current) => current.id === job.id ? { ...current, ...next } : current);
      },
    });
    if (!resumed.templateId) throw new Error('The resumed job did not return its template.');
    await waitForPublishedAiTemplate(resumed.templateId);
    await refresh();
    openStudio(resumed.templateId, { forceCloud: true });
  } catch (err) {
    await refreshAiJobs();
    toast.error(apiErrorMessage(err));
  } finally {
    resumingJobId.value = '';
  }
}

function importPsd(e) {
  const file = e.target.files?.[0];
  e.target.value = ''; // allow re-selecting the same file next time
  if (!file) return;
  // Fire-and-forget — the store runs the upload/poll to completion on its
  // own, so this handler doesn't need to stay mounted for the import to
  // keep going (navigate away, come back, it's all still in the store).
  psdImport.startImport(file, { name: file.name.replace(/\.psd$/i, ''), category: 'wedding' });
}

function openImportedTemplate() {
  if (!psdImport.completedTemplate) return;
  openStudio(psdImport.completedTemplate._id);
  psdImport.dismissCompleted();
}

async function createBlank() {
  creatingBlank.value = true;
  try {
    const tpl = await api.adminCreateBlank({ name: 'Untitled template', category: 'wedding' });
    openStudio(tpl._id);
  } catch (err) {
    toast.error(apiErrorMessage(err));
  } finally {
    creatingBlank.value = false;
  }
}

// The Studio is a standalone full-page route (no dashboard chrome) — opened
// in a new tab so the admin doesn't lose their place in the library grid,
// same as Photopea/Figma opening the editor as its own window.
function openStudio(id, { forceCloud = false } = {}) {
  if (!id) {
    toast.error('This template does not have an ID yet. Studio was not opened.');
    return;
  }
  const suffix = forceCloud ? '?source=cloud' : '';
  window.open(`/studio/templates/${id}${suffix}`, '_blank');
}

async function save(tpl) {
  try {
    await api.adminUpdate(tpl._id, { name: tpl.name, category: tpl.category, isActive: tpl.isActive, isPublic: tpl.isPublic });
    toast.success('Saved');
  } catch (err) { toast.error(apiErrorMessage(err)); }
}

async function remove(tpl) {
  if (!(await askConfirm(`Delete "${tpl.name}"?`))) return;
  try {
    await api.adminDelete(tpl._id);
    items.value = items.value.filter((x) => x._id !== tpl._id);
  } catch (err) { toast.error(apiErrorMessage(err)); }
}

onMounted(refresh);
</script>
