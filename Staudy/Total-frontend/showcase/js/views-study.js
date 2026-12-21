/* 学习者页面：首页、新建测试（上传）、存储管理、继续学习（测试列表）、用户反馈 */
;(function () {
  const { ref, reactive, computed, watch, onMounted, nextTick } = Vue
  const C = S.components

  /* ---------- 首页 ---------- */
  C.HomeView = {
    setup() {
      const tests = S.myTests
      const active = computed(() => {
        for (const test of tests.value) {
          const round = S.activeNormal(test)
          if (round) return { test, round, score: S.roundScore(round) }
        }
        return null
      })
      const pending = computed(() => tests.value.map(test => ({ test, n: S.pendingWrongCount(test) })).filter(x => x.n > 0))
      const pendingTotal = computed(() => pending.value.reduce((s, x) => s + x.n, 0))
      const recent = computed(() => tests.value.flatMap(test => S.normalRounds(test).filter(r => r.state === 'FINISHED')
        .map(round => ({ test, round, score: S.roundScore(round) })))
        .sort((a, b) => b.round.finishedAt - a.round.finishedAt).slice(0, 5))
      const openModel = () => { S.ui.modelDialog = {} }
      return { user: S.currentUser, tests, active, pending, pendingTotal, recent, hasModel: computed(() => !!S.modelConfig()), openModel }
    },
    template: `<div class="page home">
      <header class="page-head">
        <div>
          <p class="eyebrow-date">{{ fmtDate(Date.now()) }}</p>
          <h1 class="page-title">{{ t('home.hello', { name: user?.account }) }}</h1>
          <p class="muted">{{ t('home.lead') }}</p>
        </div>
      </header>
      <p v-if="!hasModel" class="banner banner--warn">
        <icon name="chip" :size="18"/><span class="grow">{{ t('home.modelNotice') }}</span>
        <button type="button" class="btn btn--small btn--ghost" @click="openModel">{{ t('home.setupModel') }}</button>
      </p>
      <div class="home__grid">
        <a href="#/new" class="home-new sheet sheet--grid">
          <span class="home-new__plus"><icon name="plus" :size="28"/></span>
          <span class="home-new__title">{{ t('home.newTitle') }}</span>
          <span class="home-new__body">{{ t('home.newBody') }}</span>
          <ol class="home-new__steps">
            <li v-for="(step, i) in t('home.newSteps')" :key="i"><span class="steps__n">{{ i + 1 }}</span>{{ step }}</li>
          </ol>
          <span class="home-new__files" aria-hidden="true"><i>PDF</i><i>PPTX</i><i>DOCX</i><i>MD</i></span>
        </a>
        <section class="home-card sheet">
          <h2 class="home-card__title"><icon name="book" :size="20"/>{{ t('home.continueTitle') }}</h2>
          <p class="muted">{{ t('home.continueBody', { n: tests.length }) }}</p>
          <a v-if="active" class="resume" :href="'#/learning/' + active.test.id">
            <span class="resume__name">{{ D(active.test.name) }}</span>
            <span class="resume__meta">{{ t('list.progress', { n: active.round.no, a: active.score.answered, b: active.score.total }) }}</span>
            <span class="resume__bar"><i :style="{ width: (active.score.answered / active.score.total * 100) + '%' }"></i></span>
            <span class="resume__go"><icon name="play" :size="16"/>{{ t('list.resume') }}</span>
          </a>
          <a class="btn btn--ghost" href="#/learning">{{ t('nav.learning') }}<icon name="right" :size="16"/></a>
        </section>
        <section class="home-card sheet">
          <h2 class="home-card__title"><icon name="target" :size="20"/>{{ t('home.reviewTitle') }}</h2>
          <p class="muted">{{ pendingTotal ? t('home.reviewBody', { n: pendingTotal }) : t('home.reviewEmpty') }}</p>
          <ul class="mini-list">
            <li v-for="x in pending" :key="x.test.id">
              <a :href="'#/learning/' + x.test.id + '/review'"><span>{{ D(x.test.name) }}</span><b class="pen-text">{{ x.n }}</b></a>
            </li>
          </ul>
        </section>
      </div>
      <section class="recent">
        <h2 class="section-title">{{ t('home.recent') }}</h2>
        <p v-if="!recent.length" class="muted">{{ t('home.recentEmpty') }}</p>
        <ol v-else class="ruled">
          <li v-for="x in recent" :key="x.round.id">
            <a :href="'#/learning/' + x.test.id + '/score/' + x.round.id" class="ruled__row">
              <span class="ruled__date">{{ fmtDate(x.round.finishedAt) }}</span>
              <span class="ruled__name">{{ D(x.test.name) }}<small>{{ t('home.roundOf', { n: x.round.no }) }}</small></span>
              <span class="ruled__score pen-text">{{ x.score.correct }}<small>/{{ x.score.total }}</small>
                <pen-mark v-if="x.score.accuracy >= 0.8" type="circle" :size="46" :animate="false" class="ruled__mark"/></span>
            </a>
          </li>
        </ol>
      </section>
    </div>`,
  }

  /* ---------- 新建测试（上传资料） ---------- */
  C.UploadView = {
    setup() {
      const draft = computed(() => S.draft())
      const fileInput = ref()
      const folderInput = ref()
      const dragging = ref(false)
      const nameDialog = ref(false)
      const nameForm = reactive({ name: '', difficulty: 'COURSE_EXAM' })
      const nameError = ref('')
      const pendingAction = ref(null)
      const folderPreview = ref(null)
      const creating = ref(false)
      const discardDialog = ref(false)
      const discarding = ref(false)
      const created = ref(null)
      const createError = ref('')
      const folderSupported = 'webkitdirectory' in document.createElement('input')
      if (draft.value) S.toast(S.t('upload.resumed'))

      const ready = computed(() => draft.value?.files.filter(f => f.status === 'READY') ?? [])
      const selected = computed(() => ready.value.filter(f => f.selected))
      const processing = computed(() => draft.value?.files.some(f => f.status === 'PROCESSING'))
      const quota = S.quota

      function openName(action) {
        pendingAction.value = action
        nameForm.name = draft.value?.name ?? ''
        nameForm.difficulty = draft.value?.difficulty ?? 'COURSE_EXAM'
        nameError.value = ''
        nameDialog.value = true
      }
      function pick(action) {
        if (!draft.value) return openName(action)
        run(action)
      }
      function run(action) {
        if (action === 'files') fileInput.value.click()
        else if (action === 'folder') folderInput.value.click()
        else if (action === 'sample') S.api.addFiles(S.sampleFiles)
        else if (Array.isArray(action)) S.api.addFiles(action)
      }
      function confirmName() {
        const name = nameForm.name.trim()
        if (!name) { nameError.value = S.t('upload.nameRequired'); return }
        if (S.myTests.value.some(t => t.name === name)) { nameError.value = S.t('upload.nameTaken'); return }
        S.api.openDraft(name, nameForm.difficulty)
        nameDialog.value = false
        if (pendingAction.value) run(pendingAction.value)
        pendingAction.value = null
      }
      const toEntries = (list) => Array.from(list).map(file => ({ name: file.name, path: file.webkitRelativePath || null, size: file.size }))
      function onFiles(event) { S.api.addFiles(toEntries(event.target.files)); event.target.value = '' }
      function onFolder(event) {
        const entries = toEntries(event.target.files)
        event.target.value = ''
        if (!entries.length) return
        const ext = (n) => n.split('.').pop().toLowerCase()
        folderPreview.value = entries.map(e => ({ ...e, ok: S.LIMITS.ext.includes(ext(e.name)) && e.size <= S.LIMITS.maxFile, on: true }))
          .map(e => ({ ...e, on: e.ok }))
      }
      function confirmFolder() {
        S.api.addFiles(folderPreview.value.filter(e => e.on))
        const skipped = folderPreview.value.filter(e => !e.ok).length
        if (skipped) S.toast(S.t('upload.skipped', { n: skipped }))
        folderPreview.value = null
      }
      function onDrop(event) {
        dragging.value = false
        const entries = toEntries(event.dataTransfer.files)
        if (!entries.length) return
        if (!draft.value) openName(entries)
        else S.api.addFiles(entries)
      }
      async function create() {
        if (creating.value || !selected.value.length) return
        creating.value = true
        createError.value = ''
        const result = await S.api.createTest()
        creating.value = false
        if (result.error) { createError.value = S.t('upload.nameTaken'); openName(null); nameError.value = S.t('upload.nameTaken'); return }
        created.value = result.test
      }
      async function discard() {
        discarding.value = true
        await S.api.discardDraft()
        discarding.value = false
        discardDialog.value = false
      }
      function startFirst() { const id = created.value.id; created.value = null; S.go('/learning/' + id + '?start=1') }
      function later() { created.value = null; S.go('/learning') }
      const stageLabel = (f) => S.t('upload.status.' + (f.status === 'READY' ? 'READY' : f.status === 'FAILED' ? 'FAILED' : f.stage))
      const stagePct = (f) => ({ WAITING: 6, UPLOAD: 35, REGISTER: 62, PARSE: 84, DONE: 100 }[f.stage] ?? 0)
      const fileIcon = (name) => /\.(pdf|docx|pptx)$/i.test(name) ? 'file' : /\.(md|txt)$/i.test(name) ? 'notebook' : 'alert'
      return { draft, fileInput, folderInput, dragging, nameDialog, nameForm, nameError, folderPreview, creating, discardDialog, discarding, created, createError,
        folderSupported, ready, selected, processing, quota, pick, confirmName, onFiles, onFolder, confirmFolder, onDrop, create, discard, startFirst, later,
        stageLabel, stagePct, fileIcon, openName, retry: S.api.retryFile, remove: S.api.removeFile, difficulties: ['BASIC', 'COURSE_EXAM', 'ADVANCED'] }
    },
    template: `<div class="page upload">
      <header class="page-head">
        <div><h1 class="page-title">{{ t('upload.title') }}</h1><p class="muted">{{ t('upload.lead') }}</p></div>
        <quota-meter compact class="page-head__aside"/>
      </header>
      <p v-if="quota.ratio >= 1" class="banner banner--error"><icon name="alert" :size="18"/><span class="grow">{{ t('quota.full', { n: fmtBytes(quota.used + quota.reserved - quota.max) }) }}</span>
        <a class="btn btn--small btn--ghost" href="#/storage">{{ t('quota.manage') }}</a></p>

      <section v-if="draft" class="draft-head">
        <div>
          <p class="muted small">{{ t('upload.draft') }}</p>
          <h2 class="draft-head__name">{{ draft.name }}</h2>
          <span class="pill">{{ t('difficulty.' + draft.difficulty) }}</span>
        </div>
        <button type="button" class="btn btn--quiet btn--small" @click="openName(null)"><icon name="pen" :size="16"/>{{ t('upload.edit') }}</button>
      </section>

      <div class="dropzone sheet sheet--grid" :class="{ 'is-drag': dragging, 'dropzone--slim': draft && draft.files.length }"
        @dragenter.prevent="dragging = true" @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="onDrop">
        <icon name="upload" :size="draft && draft.files.length ? 22 : 34" class="dropzone__icon"/>
        <p class="dropzone__title">{{ dragging ? t('upload.dropActive') : t('upload.drop') }}</p>
        <div class="dropzone__actions">
          <button type="button" class="btn btn--primary" @click="pick('files')"><icon name="file" :size="18"/>{{ t('upload.pickFiles') }}</button>
          <button type="button" class="btn btn--ghost" :disabled="!folderSupported" @click="pick('folder')"><icon name="folder" :size="18"/>{{ t('upload.pickFolder') }}</button>
          <button type="button" class="btn btn--quiet" @click="pick('sample')"><icon name="sparkle" :size="18"/>{{ t('upload.sample') }}</button>
        </div>
        <p class="dropzone__rules">{{ folderSupported ? t('upload.rules') : t('upload.folderUnsupported') }}</p>
        <input ref="fileInput" type="file" multiple hidden accept=".pdf,.docx,.pptx,.txt,.md" @change="onFiles">
        <input ref="folderInput" type="file" webkitdirectory multiple hidden @change="onFolder">
      </div>

      <section v-if="draft && draft.files.length" class="files">
        <h2 class="section-title">{{ t('upload.selectReady') }}<span class="muted small">{{ t('upload.readyCount', { a: selected.length, b: ready.length }) }}</span></h2>
        <ul class="file-list">
          <li v-for="f in draft.files" :key="f.id" class="file-row" :class="'file-row--' + f.status.toLowerCase()">
            <label class="file-row__check" :class="{ 'is-disabled': f.status !== 'READY' }">
              <input type="checkbox" v-model="f.selected" :disabled="f.status !== 'READY'" :aria-label="D(f.path || f.name)">
            </label>
            <icon :name="fileIcon(f.name)" :size="20" class="file-row__icon"/>
            <div class="file-row__main">
              <span class="file-row__name">{{ D(f.path || f.name) }}</span>
              <span class="file-row__meta">{{ fmtBytes(f.size) }}<template v-if="f.failure"><span class="file-row__fail"> {{ t(f.failure.key, f.failure.params) }}</span></template></span>
              <span v-if="f.status === 'PROCESSING'" class="file-row__bar"><i :style="{ width: stagePct(f) + '%' }"></i></span>
            </div>
            <span class="status" :class="'status--' + f.status.toLowerCase()"><spinner v-if="f.status === 'PROCESSING'" :size="12"/><icon v-else-if="f.status === 'READY'" name="check" :size="14"/><icon v-else name="alert" :size="14"/>{{ stageLabel(f) }}</span>
            <div class="file-row__actions">
              <button v-if="f.failure?.retryable" type="button" class="btn btn--small btn--ghost" @click="retry(f.id)"><icon name="refresh" :size="16"/>{{ t('common.retry') }}</button>
              <a v-if="f.failure?.quota" class="btn btn--small btn--ghost" href="#/storage">{{ t('quota.manage') }}</a>
              <button type="button" class="icon-btn" :aria-label="t('common.delete') + ' ' + D(f.name)" :disabled="f.status === 'PROCESSING'" @click="remove(f.id)"><icon name="x" :size="18"/></button>
            </div>
          </li>
        </ul>
      </section>

      <div v-if="draft" class="action-bar">
        <button type="button" class="btn btn--quiet btn--danger-text" @click="discardDialog = true"><icon name="trash" :size="18"/>{{ t('upload.discard') }}</button>
        <span class="grow"></span>
        <span class="muted small">{{ t('upload.readyCount', { a: selected.length, b: ready.length }) }}</span>
        <button type="button" class="btn btn--primary" :disabled="!selected.length || creating" @click="create"><spinner v-if="creating"/>{{ creating ? t('upload.creatingTest') : t('upload.create') }}</button>
      </div>
      <p v-else class="center-link"><a href="#/storage"><icon name="storage" :size="16"/>{{ t('quota.manage') }}</a></p>

      <app-modal v-if="nameDialog" :title="t('upload.nameTitle')" icon="pen" @close="nameDialog = false">
        <form id="name-form" class="stack" novalidate @submit.prevent="confirmName">
          <div class="field">
            <label for="test-name">{{ t('upload.testName') }}</label>
            <input id="test-name" v-model="nameForm.name" :placeholder="t('upload.namePh')" maxlength="60" autocomplete="off"
              :aria-invalid="nameError ? 'true' : null" :aria-describedby="nameError ? 'test-name-err' : null">
            <p v-if="nameError" id="test-name-err" class="field__error" role="alert"><icon name="alert" :size="16"/>{{ nameError }}</p>
          </div>
          <fieldset class="segmented">
            <legend>{{ t('upload.difficulty') }}</legend>
            <label v-for="d in difficulties" :key="d" :class="{ 'is-on': nameForm.difficulty === d }"><input v-model="nameForm.difficulty" type="radio" name="difficulty" :value="d">{{ t('difficulty.' + d) }}</label>
          </fieldset>
        </form>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" @click="nameDialog = false">{{ t('common.cancel') }}</button>
          <button type="submit" form="name-form" class="btn btn--primary">{{ draft ? t('common.save') : t('upload.next') }}</button>
        </template>
      </app-modal>

      <app-modal v-if="folderPreview" :title="t('upload.folderPreview')" icon="folder" wide @close="folderPreview = null">
        <ul class="folder-list">
          <li v-for="(e, i) in folderPreview" :key="i" :class="{ 'is-off': !e.ok }">
            <label><input type="checkbox" v-model="e.on" :disabled="!e.ok"><span class="folder-list__path">{{ e.path }}</span></label>
            <span class="muted small">{{ e.ok ? fmtBytes(e.size) : t('upload.status.FAILED') }}</span>
          </li>
        </ul>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" @click="folderPreview = null">{{ t('common.cancel') }}</button>
          <button type="button" class="btn btn--primary" :disabled="!folderPreview.some(e => e.on)" @click="confirmFolder">{{ t('upload.addMore') }}（{{ folderPreview.filter(e => e.on).length }}）</button>
        </template>
      </app-modal>

      <app-modal v-if="discardDialog" :title="t('upload.discard')" icon="trash" tone="danger" :busy="discarding" @close="discardDialog = false">
        <p>{{ t('upload.discardConfirm', { n: draft?.files.length ?? 0 }) }}</p>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" :disabled="discarding" @click="discardDialog = false">{{ t('common.cancel') }}</button>
          <button type="button" class="btn btn--danger" :disabled="discarding" @click="discard"><spinner v-if="discarding"/>{{ discarding ? t('upload.discarding') : t('upload.discard') }}</button>
        </template>
      </app-modal>

      <app-modal v-if="created" :title="t('upload.createdTitle')" icon="check" tone="ok" @close="later">
        <p>{{ t('upload.createdBody', { name: created.name, n: created.files.length }) }}</p>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" @click="later">{{ t('upload.later') }}</button>
          <button type="button" class="btn btn--primary" @click="startFirst"><icon name="play" :size="16"/>{{ t('upload.start') }}</button>
        </template>
      </app-modal>
    </div>`,
  }

  /* ---------- 存储管理 ---------- */
  C.StorageView = {
    setup() {
      const target = ref(null)
      const draft = computed(() => S.draft())
      const discarding = ref(false)
      const size = (test) => test.files.reduce((s, f) => s + f.size, 0)
      const draftSize = computed(() => draft.value?.files.filter(f => f.status !== 'FAILED').reduce((s, f) => s + f.size, 0) ?? 0)
      const jobs = computed(() => S.db.jobs.filter(j => S.db.tests.some(t => t.id === j.testId && t.owner === S.db.session) || j.status === 'SUCCEEDED').slice(0, 6))
      async function discard() { discarding.value = true; await S.api.discardDraft(); discarding.value = false }
      return { tests: S.myTests, target, draft, draftSize, discarding, discard, size, jobs }
    },
    template: `<div class="page storage">
      <header class="page-head"><div><h1 class="page-title">{{ t('storage.title') }}</h1><p class="muted">{{ t('storage.lead') }}</p></div></header>
      <quota-meter class="sheet"/>
      <section>
        <h2 class="section-title">{{ t('storage.tests') }}</h2>
        <ul class="table-list">
          <li v-for="test in tests" :key="test.id">
            <span class="table-list__main"><b>{{ D(test.name) }}</b><small class="muted">{{ t('common.files', { n: test.files.length }) }}</small></span>
            <span class="table-list__num"><small class="muted">{{ t('storage.releasable') }}</small>{{ fmtBytes(size(test)) }}</span>
            <button type="button" class="btn btn--small btn--ghost btn--danger-text" @click="target = test"><icon name="trash" :size="16"/>{{ t('common.delete') }}</button>
          </li>
          <li v-if="!tests.length" class="muted">{{ t('list.empty') }}</li>
        </ul>
      </section>
      <section>
        <h2 class="section-title">{{ t('storage.draft') }}</h2>
        <ul class="table-list">
          <li v-if="draft">
            <span class="table-list__main"><b>{{ draft.name }}</b><small class="muted">{{ t('common.files', { n: draft.files.length }) }}</small></span>
            <span class="table-list__num">{{ fmtBytes(draftSize) }}</span>
            <button type="button" class="btn btn--small btn--ghost btn--danger-text" :disabled="discarding" @click="discard"><spinner v-if="discarding" :size="14"/>{{ discarding ? t('upload.discarding') : t('upload.discard') }}</button>
          </li>
          <li v-else class="muted">{{ t('storage.noDraft') }}</li>
        </ul>
      </section>
      <section>
        <h2 class="section-title">{{ t('storage.jobs') }}</h2>
        <ul class="table-list">
          <li v-for="job in jobs" :key="job.id">
            <span class="table-list__main"><b>{{ D(job.name) }}</b><small class="muted">{{ fmtBytes(job.bytes) }}</small></span>
            <span class="status" :class="'status--' + (job.status === 'SUCCEEDED' ? 'ready' : job.status === 'FAILED' ? 'failed' : 'processing')">
              <spinner v-if="job.status === 'RUNNING' || job.status === 'WAITING'" :size="12"/><icon v-else-if="job.status === 'SUCCEEDED'" name="check" :size="14"/>{{ t('storage.job.' + job.status) }}</span>
          </li>
          <li v-if="!jobs.length" class="muted">{{ t('storage.noJobs') }}</li>
        </ul>
      </section>
      <p v-if="draft || $S.quota.value.free > 0" class="center-link"><a href="#/new"><icon name="left" :size="16"/>{{ t('storage.backToUpload') }}</a></p>
      <delete-test-dialog v-if="target" :test="target" @close="target = null"/>
    </div>`,
  }

  /* ---------- 删除测试弹窗 ---------- */
  C.DeleteTestDialog = {
    props: { test: Object },
    emits: ['close'],
    setup(props, { emit }) {
      const busy = ref(false)
      async function confirm() {
        busy.value = true
        const name = S.D(props.test.name)
        await S.api.deleteTest(props.test.id)
        busy.value = false
        S.toast(S.t('list.deleted', { name }), 'ok')
        emit('close')
      }
      return { busy, confirm }
    },
    template: `<app-modal :title="t('list.deleteTitle')" icon="trash" tone="danger" :busy="busy" @close="$emit('close')">
      <p>{{ t('list.deleteBody', { name: D(test.name) }) }}</p>
      <ul class="scope scope--danger"><li v-for="item in t('list.deleteScope')" :key="item"><span>{{ item }}</span></li></ul>
      <template #actions><span class="grow"></span>
        <button type="button" class="btn btn--quiet" :disabled="busy" @click="$emit('close')">{{ t('common.cancel') }}</button>
        <button type="button" class="btn btn--danger" :disabled="busy" @click="confirm"><spinner v-if="busy"/>{{ busy ? t('list.deleting') : t('list.confirmDelete') }}</button>
      </template>
    </app-modal>`,
  }

  /* ---------- 继续学习（测试列表） ---------- */
  C.ListView = {
    setup() {
      const state = ref('loading')
      const target = ref(null)
      async function load() {
        state.value = 'loading'
        try { await S.api.loadList(); state.value = 'ready' } catch { state.value = 'error' }
      }
      onMounted(load)
      function info(test) {
        const g = test.generation
        const active = S.activeNormal(test)
        const last = S.lastFinished(test)
        if (g?.state === 'RUNNING') return { kind: 'gen', text: S.t('list.generating') }
        if (g?.state === 'FAILED') return { kind: 'fail', text: S.t('list.failed') }
        if (active) { const s = S.roundScore(active); return { kind: 'active', text: S.t('list.progress', { n: active.no, a: s.answered, b: s.total }), pct: s.answered / s.total } }
        if (last) { const s = S.roundScore(last); return { kind: 'done', text: S.t('list.finished', { n: last.no }), score: s } }
        return { kind: 'new', text: S.t('list.notStarted') }
      }
      return { tests: S.myTests, state, load, info, target, last: S.lastFinished, pending: S.pendingWrongCount, active: S.activeNormal }
    },
    template: `<div class="page list">
      <header class="page-head">
        <div><h1 class="page-title">{{ t('list.title') }}</h1><p class="muted">{{ t('list.lead') }}</p></div>
        <a class="btn btn--primary page-head__aside" href="#/new"><icon name="plus" :size="18"/>{{ t('nav.newTest') }}</a>
      </header>
      <div v-if="state === 'loading'" class="skeletons" role="status" :aria-label="t('common.loading')"><i v-for="n in 2" :key="n" class="skeleton"></i></div>
      <div v-else-if="state === 'error'" class="empty sheet" role="alert">
        <icon name="alert" :size="28"/><p>{{ t('list.loadError') }}</p>
        <button type="button" class="btn btn--ghost" @click="load"><icon name="refresh" :size="18"/>{{ t('common.reload') }}</button>
      </div>
      <div v-else-if="!tests.length" class="empty sheet sheet--grid">
        <icon name="book" :size="30"/><p class="empty__title">{{ t('list.empty') }}</p><p class="muted">{{ t('list.emptyBody') }}</p>
        <a class="btn btn--primary" href="#/new"><icon name="plus" :size="18"/>{{ t('nav.newTest') }}</a>
      </div>
      <ul v-else class="tests">
        <li v-for="test in tests" :key="test.id" class="test-row sheet">
          <div class="test-row__main">
            <h2 class="test-row__name">{{ D(test.name) }}</h2>
            <p class="test-row__meta">
              <span class="pill">{{ t('difficulty.' + test.difficulty) }}</span>
              <span><icon name="file" :size="15"/>{{ t('common.files', { n: test.files.length }) }}</span>
              <span>{{ t('list.created', { d: fmtDate(test.createdAt) }) }}</span>
            </p>
            <p class="test-row__state" :class="'is-' + info(test).kind">
              <spinner v-if="info(test).kind === 'gen'" :size="14"/><icon v-else-if="info(test).kind === 'fail'" name="alert" :size="16"/>
              {{ info(test).text }}
              <b v-if="info(test).score" class="pen-text">{{ info(test).score.correct }}/{{ info(test).score.total }}</b>
            </p>
            <span v-if="info(test).kind === 'active'" class="thin-bar"><i :style="{ width: info(test).pct * 100 + '%' }"></i></span>
          </div>
          <div class="test-row__actions">
            <a class="btn btn--primary" :href="'#/learning/' + test.id + (active(test) || test.generation ? '' : '?start=1')">
              <icon name="play" :size="16"/>{{ active(test) ? t('list.resume') : t('list.study') }}</a>
            <a v-if="last(test)" class="btn btn--ghost" :href="'#/learning/' + test.id + '/score/' + last(test).id">{{ t('list.score') }}</a>
            <a class="btn btn--ghost" :href="'#/learning/' + test.id + '/review'">{{ t('list.review') }}<span v-if="pending(test)" class="count">{{ pending(test) }}</span></a>
            <button type="button" class="icon-btn" :aria-label="t('list.delete') + ' ' + D(test.name)" @click="target = test"><icon name="trash" :size="18"/></button>
          </div>
        </li>
      </ul>
      <delete-test-dialog v-if="target" :test="target" @close="target = null"/>
    </div>`,
  }

  /* ---------- 用户反馈 ---------- */
  C.FeedbackView = {
    setup() {
      const body = ref('')
      const busy = ref(false)
      const error = ref('')
      const sent = ref(false)
      const length = computed(() => Array.from(body.value).length)
      async function submit() {
        if (busy.value) return
        error.value = ''
        sent.value = false
        if (!body.value.trim()) { error.value = S.t('feedback.empty'); return }
        if (length.value > 2000) { error.value = S.t('feedback.tooLong'); return }
        busy.value = true
        await S.api.sendFeedback(body.value)
        busy.value = false
        body.value = ''
        sent.value = true
      }
      return { body, busy, error, sent, length, submit }
    },
    template: `<div class="page page--narrow">
      <header class="page-head"><div><h1 class="page-title">{{ t('feedback.title') }}</h1><p class="muted">{{ t('feedback.lead') }}</p></div></header>
      <form class="sheet sheet--lined feedback" novalidate @submit.prevent="submit">
        <label for="fb-body" class="field__label">{{ t('feedback.label') }}</label>
        <textarea id="fb-body" v-model="body" rows="8" :placeholder="t('feedback.ph')" :disabled="busy" :aria-invalid="error ? 'true' : null" aria-describedby="fb-count" @input="sent = false"></textarea>
        <div class="feedback__foot">
          <span id="fb-count" class="small" :class="length > 2000 ? 'text-error' : 'muted'">{{ t('feedback.count', { n: length }) }}</span>
          <span class="grow"></span>
          <button type="submit" class="btn btn--primary" :disabled="busy"><spinner v-if="busy"/>{{ busy ? t('feedback.sending') : t('feedback.send') }}</button>
        </div>
        <p v-if="error" class="banner banner--error" role="alert"><icon name="alert" :size="18"/>{{ error }}</p>
        <p v-if="sent" class="banner banner--ok" role="status"><icon name="check" :size="18"/>{{ t('feedback.sent') }}</p>
      </form>
    </div>`,
  }
})()
