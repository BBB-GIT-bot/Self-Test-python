/* 测试页：新轮设置 → 生成题目 → 作答（计时、判分、红笔批改）→ 解析与 AI 追问 → 本轮成绩
 * 错题本：列表、详情、复习加练、单题重做 */
;(function () {
  const { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } = Vue
  const C = S.components
  const LIMIT = { SINGLE: 60, MULTI: 60, SUBJECTIVE: 1200 }

  /* ---------- 新轮设置 ---------- */
  C.RoundSettingsDialog = {
    props: { test: Object },
    emits: ['close', 'confirm'],
    setup(props, { emit }) {
      const last = S.lastFinished(props.test)
      const form = reactive({ mode: 'CHOICE_ONLY', subjectiveCount: 3, difficulty: last?.settings?.difficulty ?? props.test.difficulty ?? 'COURSE_EXAM' })
      watch(() => form.mode, (mode) => { form.subjectiveCount = mode === 'MIXED' ? 2 : 3 })
      const slots = computed(() => {
        if (form.mode === 'SUBJECTIVE_ONLY') return Array(form.subjectiveCount).fill('SUBJECTIVE')
        if (form.mode === 'CHOICE_ONLY') return Array.from({ length: 20 }, (_, i) => [0, 3, 4, 7, 9, 10, 13, 15, 16, 18].includes(i) ? 'MULTI' : 'SINGLE')
        const choice = 20 - form.subjectiveCount
        return [...Array.from({ length: choice }, (_, i) => (i % 2 ? 'MULTI' : 'SINGLE')), ...Array(form.subjectiveCount).fill('SUBJECTIVE')]
      })
      const rule = computed(() => form.mode === 'CHOICE_ONLY' ? S.t('round.ruleChoice')
        : form.mode === 'SUBJECTIVE_ONLY' ? S.t('round.ruleSubj', { n: form.subjectiveCount })
          : S.t('round.ruleMixed', { n: form.subjectiveCount, c: 20 - form.subjectiveCount }))
      const confirm = () => emit('confirm', { ...form })
      return { form, slots, rule, confirm, modes: ['CHOICE_ONLY', 'SUBJECTIVE_ONLY', 'MIXED'], difficulties: ['BASIC', 'COURSE_EXAM', 'ADVANCED'], cap: S.ROUND_CAP }
    },
    template: `<app-modal :title="t('round.settingsTitle')" icon="layers" wide @close="$emit('close')">
      <form id="round-form" class="stack" @submit.prevent="confirm">
        <fieldset class="segmented segmented--wide">
          <legend>{{ t('round.mode') }}</legend>
          <label v-for="m in modes" :key="m" :class="{ 'is-on': form.mode === m }"><input v-model="form.mode" type="radio" name="mode" :value="m">{{ t('round.modes.' + m) }}</label>
        </fieldset>
        <div v-if="form.mode !== 'CHOICE_ONLY'" class="field">
          <span class="field__label" id="subj-label">{{ t('round.subjCount') }}</span>
          <div class="stepper" role="group" aria-labelledby="subj-label">
            <button type="button" class="icon-btn" :disabled="form.subjectiveCount <= 2" :aria-label="'−1'" @click="form.subjectiveCount--">−</button>
            <output aria-live="polite">{{ t('common.questions', { n: form.subjectiveCount }) }}</output>
            <button type="button" class="icon-btn" :disabled="form.subjectiveCount >= 5" :aria-label="'+1'" @click="form.subjectiveCount++">+</button>
          </div>
        </div>
        <fieldset class="segmented">
          <legend>{{ t('round.difficulty') }}</legend>
          <label v-for="d in difficulties" :key="d" :class="{ 'is-on': form.difficulty === d }"><input v-model="form.difficulty" type="radio" name="round-difficulty" :value="d">{{ t('difficulty.' + d) }}</label>
        </fieldset>
        <div class="distribution">
          <div class="distribution__slots" aria-hidden="true">
            <i v-for="(kind, i) in slots" :key="form.mode + i" :class="'slot slot--' + kind.toLowerCase()" :style="{ animationDelay: i * 18 + 'ms' }"></i>
          </div>
          <p class="distribution__legend small">
            <span><i class="slot slot--single"></i>{{ t('round.legendSingle') }}</span>
            <span><i class="slot slot--multi"></i>{{ t('round.legendMulti') }}</span>
            <span><i class="slot slot--subjective"></i>{{ t('round.legendSubj') }}</span>
          </p>
          <p>{{ rule }}</p>
          <p class="muted small"><icon name="clock" :size="15"/> {{ t('round.timing') }}</p>
          <p class="note small"><icon name="info" :size="15"/> {{ t('round.demoNote', { n: cap }) }}</p>
        </div>
      </form>
      <template #actions><span class="grow"></span>
        <button type="button" class="btn btn--quiet" @click="$emit('close')">{{ t('common.cancel') }}</button>
        <button type="submit" form="round-form" class="btn btn--primary"><icon name="sparkle" :size="18"/>{{ t('round.generate') }}</button>
      </template>
    </app-modal>`,
  }

  /* ---------- 生成中 / 生成失败 ---------- */
  C.GenerationPanel = {
    props: { test: Object, compact: Boolean },
    emits: ['retry'],
    setup(props) {
      const progress = computed(() => S.genProgress(props.test))
      const failed = computed(() => props.test.generation?.state === 'FAILED')
      const steps = computed(() => S.t('round.genSteps'))
      const stepState = (i) => failed.value ? (i < 2 ? 'done' : i === 2 ? 'fail' : 'todo') : progress.value * 4 > i + 1 ? 'done' : progress.value * 4 > i ? 'now' : 'todo'
      return { progress, failed, steps, stepState }
    },
    template: `<section class="gen sheet" :class="{ 'gen--compact': compact, 'gen--failed': failed }" aria-live="polite">
      <div v-if="!compact" class="gen__docs" aria-hidden="true">
        <div v-for="(f, i) in test.files.slice(0, 4)" :key="f.id" class="gen__doc" :style="{ animationDelay: i * .35 + 's' }">
          <icon name="file" :size="16"/><span>{{ D(f.name) }}</span><i></i><i></i><i></i>
        </div>
        <span v-if="!failed" class="gen__scan"></span>
      </div>
      <div class="gen__body">
        <h2 class="gen__title">{{ failed ? t('round.genFail') : compact ? t('score.nextGenerating') : t('round.genTitle') }}</h2>
        <p v-if="!compact && !failed" class="muted">{{ t('round.genLead', { n: test.files.length }) }}</p>
        <ol v-if="!compact" class="gen__steps">
          <li v-for="(step, i) in steps" :key="i" :class="'is-' + stepState(i)">
            <span class="gen__dot"><spinner v-if="stepState(i) === 'now'" :size="14"/><icon v-else-if="stepState(i) === 'done'" name="check" :size="14"/><icon v-else-if="stepState(i) === 'fail'" name="x" :size="14"/></span>{{ step }}
          </li>
        </ol>
        <div v-if="!failed" class="thin-bar thin-bar--ink" role="progressbar" :aria-valuenow="Math.round(progress * 100)" aria-valuemin="0" aria-valuemax="100"><i :style="{ width: progress * 100 + '%' }"></i></div>
        <div v-else class="actions">
          <button type="button" class="btn btn--primary" @click="$emit('retry')"><icon name="refresh" :size="18"/>{{ compact ? t('score.retryNext') : t('round.regenerate') }}</button>
          <a v-if="!compact" class="btn btn--quiet" href="#/learning">{{ t('round.backToList') }}</a>
        </div>
      </div>
    </section>`,
  }

  /* ---------- 题目卷面（作答和回看解析共用） ---------- */
  C.QuestionSheet = {
    props: { q: Object, number: Number, attempt: Object, interactive: Boolean, modelValue: Array, disabled: Boolean, mark: String },
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      const group = 'q-' + Math.random().toString(36).slice(2, 7)
      const toggle = (id) => {
        if (!props.interactive || props.disabled) return
        const current = props.modelValue ?? []
        if (props.q.kind === 'SINGLE') emit('update:modelValue', [id])
        else emit('update:modelValue', current.includes(id) ? current.filter(x => x !== id) : [...current, id].sort())
      }
      const optionState = (id) => {
        if (props.interactive) return (props.modelValue ?? []).includes(id) ? 'picked' : ''
        if (!props.attempt) return ''
        const right = props.q.answer.includes(id)
        const picked = (props.attempt.selected ?? []).includes(id)
        return right && picked ? 'right-picked' : right ? 'right' : picked ? 'wrong-picked' : ''
      }
      return { group, toggle, optionState }
    },
    template: `<article class="qsheet sheet sheet--grid" :class="{ 'is-locked': disabled }">
      <header class="qsheet__head">
        <span class="qsheet__no">{{ t('quiz.qOf', { i: number }) }}
          <pen-mark v-if="mark === 'correct'" type="circle" :size="78" class="qsheet__no-mark"/>
        </span>
        <span class="pill" :class="'pill--' + q.kind.toLowerCase()">{{ t('kind.' + q.kind) }}</span>
      </header>
      <rich-text class="qsheet__stem exam" :text="q.stem"/>
      <fieldset v-if="q.kind !== 'SUBJECTIVE'" class="options" :disabled="!interactive || disabled">
        <legend class="sr-only">{{ q.kind === 'SINGLE' ? t('quiz.legendSingle') : t('quiz.legendMulti') }}</legend>
        <p v-if="interactive" class="options__legend">{{ q.kind === 'SINGLE' ? t('quiz.legendSingle') : t('quiz.legendMulti') }}</p>
        <label v-for="opt in q.options" :key="opt.id" class="option" :class="optionState(opt.id) ? 'is-' + optionState(opt.id) : ''">
          <input v-if="interactive" :type="q.kind === 'SINGLE' ? 'radio' : 'checkbox'" :name="group" :value="opt.id"
            :checked="(modelValue || []).includes(opt.id)" @change="toggle(opt.id)">
          <span class="option__letter">{{ opt.id }}
            <pen-mark v-if="optionState(opt.id) === 'right' || optionState(opt.id) === 'right-picked'" type="circle" :size="40" class="option__mark" :label="t('quiz.correctAnswer')"/>
            <pen-mark v-else-if="optionState(opt.id) === 'wrong-picked'" type="check" :size="40" class="option__mark option__mark--check" :label="t('quiz.yourAnswer')"/>
          </span>
          <span class="option__text"><rich-text :text="opt" inline/></span>
          <span v-if="interactive && q.kind === 'MULTI'" class="option__box" aria-hidden="true"><icon name="check" :size="14"/></span>
        </label>
      </fieldset>
      <slot/>
      <pen-mark v-if="mark === 'correct'" type="circle" :size="230" class="qsheet__big-mark" :label="t('quiz.correct')"/>
      <pen-mark v-else-if="mark === 'wrong' || mark === 'timeout'" type="check" :size="170" class="qsheet__big-mark qsheet__big-mark--check" :label="mark === 'timeout' ? t('quiz.timeout') : t('quiz.wrong')"/>
    </article>`,
  }

  /* ---------- 答案与解析 ---------- */
  C.AttemptReview = {
    props: { q: Object, attempt: Object },
    setup(props) {
      const L = S.L
      const sourceLabel = computed(() => {
        const s = props.q.source
        const parts = [S.D(s.path || s.file)]
        if (s.page) parts.push(S.t('quiz.page', { n: s.page }))
        if (s.lines) parts.push(S.t('quiz.lines', { a: s.lines[0], b: s.lines[1] }))
        return parts
      })
      const missed = computed(() => (props.attempt.hits ?? []).map((hit, i) => hit ? null : L(props.q.points[i])).filter(Boolean))
      const reason = computed(() => {
        if (!props.attempt.hits) return ''
        const a = props.attempt.hits.filter(Boolean).length
        const verdict = props.attempt.correct ? S.t('quiz.verdictOk') : S.t('quiz.verdictNg', { miss: missed.value[0] ?? '' })
        return S.t('quiz.reasonText', { a, b: props.q.points.length, verdict })
      })
      return { sourceLabel, reason }
    },
    template: `<section class="review-block">
      <h3 class="review-block__title">{{ t('quiz.review') }}</h3>
      <p v-if="attempt.status === 'TIMED_OUT'" class="muted">{{ t('quiz.timeoutBody') }}</p>
      <template v-if="q.kind === 'SUBJECTIVE'">
        <div v-if="attempt.text" class="answer-text"><span class="label">{{ t('quiz.yourAnswer') }}</span><p class="saved-answer">{{ D(attempt.text) }}</p></div>
        <div class="answer-text answer-text--ref"><span class="label">{{ t('quiz.reference') }}</span><rich-text :text="q.reference" class="exam"/></div>
        <div class="points"><span class="label">{{ t('quiz.points') }}</span>
          <ul><li v-for="(point, i) in q.points" :key="i" :class="attempt.hits ? (attempt.hits[i] ? 'is-hit' : 'is-miss') : ''">
            <icon :name="attempt.hits ? (attempt.hits[i] ? 'check' : 'x') : 'dots'" :size="16"/><span>{{ L(point) }}</span>
            <small v-if="attempt.hits">{{ attempt.hits[i] ? t('quiz.hit') : t('quiz.miss') }}</small></li></ul>
        </div>
        <div v-if="reason" class="answer-text"><span class="label">{{ t('quiz.reason') }}</span><p>{{ reason }}</p></div>
      </template>
      <dl v-else class="answer-pair">
        <div><dt>{{ t('quiz.yourAnswer') }}</dt><dd :class="{ 'text-pen': !attempt.correct }">{{ attempt.selected?.length ? attempt.selected.join('、') : t('quiz.noAnswer') }}</dd></div>
        <div><dt>{{ t('quiz.correctAnswer') }}</dt><dd>{{ q.answer.join('、') }}</dd></div>
      </dl>
      <rich-text class="review-block__exp" :text="q.explanation"/>
      <p class="source"><icon name="file" :size="16"/><span class="label">{{ t('quiz.source') }}</span>
        <span>{{ sourceLabel.join('　') }}</span><span class="muted">「{{ L(q.source.section) }}」</span></p>
    </section>`,
  }

  /* ---------- 向 AI 追问（题内追问） ---------- */
  C.ChatPanel = {
    props: { wrong: Object },
    setup(props) {
      const draft = ref('')
      const composing = ref(false)
      const busy = ref(false)
      const shown = reactive({})
      const viewport = ref()
      const length = computed(() => Array.from(draft.value).length)
      const waiting = computed(() => props.wrong.chat.some(c => c.status === 'RUNNING'))
      const canSend = computed(() => draft.value.trim() && length.value <= 2000 && !busy.value && !waiting.value)
      const scroll = () => nextTick(() => { const el = viewport.value; if (el) el.scrollTop = el.scrollHeight })
      onMounted(scroll)

      function stream(turn) {
        shown[turn.id] = 0
        const total = Array.from(turn.reply).length
        const timer = setInterval(() => {
          shown[turn.id] = Math.min(total, shown[turn.id] + Math.max(2, Math.round(total / 60)))
          scroll()
          if (shown[turn.id] >= total) { clearInterval(timer); delete shown[turn.id] }
        }, 24)
      }
      async function run(turn) {
        turn.status = 'RUNNING'
        scroll()
        try {
          turn.reply = await S.api.chat(props.wrong, turn.content)
          turn.status = 'SUCCEEDED'
          stream(turn)
        } catch {
          turn.status = 'FAILED'
          scroll()
        }
      }
      async function send() {
        if (!canSend.value) return
        busy.value = true
        const ok = await S.requireModel('chat')
        busy.value = false
        if (!ok) return
        const turn = reactive({ id: S.uid('c'), content: draft.value.trim(), reply: null, status: 'RUNNING', at: Date.now() })
        props.wrong.chat.push(turn)
        const saved = props.wrong.chat[props.wrong.chat.length - 1]
        draft.value = ''
        await run(saved)
      }
      async function resend(turn) {
        if (waiting.value) return
        const ok = await S.requireModel('chat')
        if (ok) await run(turn)
      }
      function onKey(event) {
        if (event.key !== 'Enter' || event.shiftKey) return
        if (composing.value || event.isComposing || event.keyCode === 229) return
        event.preventDefault()
        send()
      }
      const visible = (turn) => shown[turn.id] !== undefined ? Array.from(turn.reply).slice(0, shown[turn.id]).join('') : S.D(turn.reply)
      return { draft, composing, busy, viewport, length, waiting, canSend, send, resend, onKey, visible, shown }
    },
    template: `<section class="chat sheet sheet--lined" :aria-label="t('chat.title')">
      <h3 class="chat__title"><icon name="message" :size="18"/>{{ t('chat.title') }}</h3>
      <p v-if="!wrong.chat.length" class="muted small">{{ t('chat.empty') }}</p>
      <div v-else ref="viewport" class="chat__log" tabindex="0" :aria-label="t('chat.title')">
        <div v-for="turn in wrong.chat" :key="turn.id" class="chat__turn">
          <p class="bubble bubble--me">{{ D(turn.content) }}</p>
          <div v-if="turn.status === 'RUNNING'" class="bubble bubble--ai bubble--typing" role="status"><span>{{ t('chat.thinking') }}</span><i></i><i></i><i></i></div>
          <div v-else-if="turn.status === 'FAILED'" class="bubble bubble--fail" role="alert">
            <icon name="alert" :size="16"/><span>{{ t('chat.failed') }}</span>
            <button type="button" class="btn btn--small btn--ghost" :disabled="waiting" @click="resend(turn)"><icon name="refresh" :size="15"/>{{ t('chat.resend') }}</button>
          </div>
          <div v-else-if="turn.reply" class="bubble bubble--ai" :class="{ 'is-streaming': shown[turn.id] !== undefined }"><rich-text :text="visible(turn)"/></div>
        </div>
      </div>
      <div v-if="!wrong.chat.length" class="chat__suggest">
        <button v-for="s in t('chat.suggestions')" :key="s" type="button" class="chip" @click="draft = s">{{ s }}</button>
      </div>
      <form class="chat__form" @submit.prevent="send">
        <label class="sr-only" :for="'chat-' + wrong.id">{{ t('chat.title') }}</label>
        <textarea :id="'chat-' + wrong.id" v-model="draft" rows="2" :placeholder="t('chat.ph')" :aria-invalid="length > 2000 ? 'true' : null"
          @keydown="onKey" @compositionstart="composing = true" @compositionend="composing = false"></textarea>
        <button type="submit" class="btn btn--primary" :disabled="!canSend" :aria-label="t('chat.send')"><spinner v-if="busy || waiting" :size="16"/><icon v-else name="send" :size="18"/><span class="hide-sm">{{ waiting ? t('chat.sending') : t('chat.send') }}</span></button>
      </form>
      <p v-if="length > 2000" class="field__error" role="alert">{{ t('chat.tooLong') }}</p>
    </section>`,
  }

  /* ---------- 剩余时间圆环 ---------- */
  C.TimerRing = {
    props: { remaining: Number, total: Number },
    setup(props) {
      const ratio = computed(() => Math.max(0, Math.min(1, props.remaining / props.total)))
      const text = computed(() => { const s = Math.max(0, props.remaining); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') })
      const level = computed(() => ratio.value <= 0.15 ? 'danger' : ratio.value <= 0.35 ? 'warn' : 'ok')
      return { ratio, text, level }
    },
    template: `<div class="timer" :class="'timer--' + level">
      <svg viewBox="0 0 44 44" width="52" height="52" aria-hidden="true"><circle cx="22" cy="22" r="19" class="timer__track"/>
        <circle cx="22" cy="22" r="19" class="timer__arc" pathLength="1" :style="{ strokeDashoffset: 1 - ratio }"/></svg>
      <span class="timer__text"><small>{{ t('quiz.remaining') }}</small><time role="timer" :datetime="'PT' + Math.max(0, remaining) + 'S'">{{ text }}</time></span>
    </div>`,
  }

  /* ---------- 答题流程控制 ---------- */
  C.QuizRunner = {
    props: { test: Object, round: Object },
    emits: ['finished'],
    setup(props, { emit }) {
      const index = computed(() => props.round.position)
      const item = computed(() => props.round.items[index.value])
      const q = computed(() => S.findQuestion(item.value.qid))
      const attempt = computed(() => item.value.attempt)
      const selected = ref([])
      const texts = reactive({})
      const submitting = ref(false)
      const advancing = ref(false)
      const activating = ref(false)
      const sheetTop = ref()
      const wrong = computed(() => props.test.wrongs.find(w => w.id === item.value.wrongId) ?? null)
      const fast = () => S.prefs.demo.fast
      const limit = computed(() => LIMIT[q.value.kind] / (fast() ? 10 : 1))

      const phase = computed(() => {
        const a = attempt.value
        if (!a) return 'answer'
        if (['SAVED', 'GRADING', 'GRADING_FAILED'].includes(a.status)) return 'grading'
        if (a.correct) return 'correct'
        return a.status === 'TIMED_OUT' ? 'timeout' : 'wrong'
      })
      const deadline = computed(() => props.round.deadlines[index.value] ?? null)
      const remaining = computed(() => deadline.value ? Math.ceil((deadline.value - S.ui.now) / 1000) : null)
      const timerOn = computed(() => props.round.timed && phase.value === 'answer' && deadline.value)
      const length = computed(() => Array.from(texts[item.value.qid] ?? '').length)
      const kindLabel = computed(() => props.round.kind === 'NORMAL' ? S.t('quiz.round', { n: props.round.no }) : S.t('quiz.' + (props.round.kind === 'REDO' ? 'redo' : 'practice')))
      const isLast = computed(() => index.value === props.round.items.length - 1)
      const backHref = computed(() => props.round.kind === 'NORMAL' ? '#/learning' : '#/learning/' + props.test.id + '/review')

      function activate() {
        if (!props.round.timed || attempt.value || deadline.value) return
        activating.value = true
        setTimeout(() => {
          activating.value = false
          if (!props.round.deadlines[index.value]) props.round.deadlines[index.value] = Date.now() + limit.value * 1000
        }, 650)
      }
      watch(index, () => {
        selected.value = []
        activate()
        nextTick(() => sheetTop.value?.focus({ preventScroll: true }))
        window.scrollTo({ top: 0, behavior: 'smooth' })
      })
      onMounted(() => {
        activate()
        if (attempt.value?.status === 'GRADING') runGrading()
        if (phase.value === 'correct') scheduleAdvance()
      })
      watch(remaining, (left) => {
        if (left === null || left > 0 || phase.value !== 'answer' || submitting.value) return
        item.value.attempt = { status: 'TIMED_OUT', selected: null, text: texts[item.value.qid] || null, correct: false, hits: null, at: Date.now() }
        S.recordWrong(props.test, props.round, index.value)
        props.round.state = 'REVIEWING'
      })

      let advanceTimer
      onBeforeUnmount(() => clearTimeout(advanceTimer))
      function scheduleAdvance() {
        clearTimeout(advanceTimer)
        advanceTimer = setTimeout(advance, 1500)
      }
      function advance() {
        clearTimeout(advanceTimer)
        if (isLast.value) {
          props.round.state = 'FINISHED'
          props.round.finishedAt = Date.now()
          emit('finished', props.round)
        } else {
          props.round.position++
          props.round.state = 'ANSWERING'
        }
      }
      async function next() {
        advancing.value = true
        await S.wait(300)
        advancing.value = false
        advance()
      }
      function settle() {
        S.recordWrong(props.test, props.round, index.value)
        if (attempt.value.correct) scheduleAdvance()
        else props.round.state = 'REVIEWING'
      }
      async function submitChoice() {
        if (!selected.value.length || submitting.value) return
        submitting.value = true
        await S.wait(450)
        submitting.value = false
        if (attempt.value) return
        item.value.attempt = { status: 'GRADED', selected: [...selected.value], text: null, correct: S.sameSet(selected.value, q.value.answer), hits: null, at: Date.now() }
        settle()
      }
      async function submitText() {
        const text = texts[item.value.qid] ?? ''
        if (!text.trim() || length.value > 8000 || submitting.value) return
        submitting.value = true
        await S.wait(500)
        submitting.value = false
        if (attempt.value) return
        item.value.attempt = { status: 'SAVED', selected: null, text, correct: null, hits: null, at: Date.now() }
        await grade()
      }
      async function grade() {
        const ok = await S.requireModel('grade')
        if (!ok) return
        attempt.value.status = 'GRADING'
        await runGrading()
      }
      async function runGrading() {
        await S.wait(2300)
        const a = item.value.attempt
        if (!a || a.status !== 'GRADING') return
        if (S.prefs.demo.failGrade) { a.status = 'GRADING_FAILED'; return }
        Object.assign(a, { status: 'GRADED', ...S.gradeText(q.value, a.text), at: Date.now() })
        settle()
      }
      function changeModel() { S.ui.modelDialog = {} }
      const boxState = (it, i) => {
        if (i === index.value && (!it.attempt || ['SAVED', 'GRADING', 'GRADING_FAILED'].includes(it.attempt.status))) return 'current'
        if (!it.attempt) return 'todo'
        if (it.attempt.status === 'TIMED_OUT') return 'timeout'
        if (it.attempt.correct === true) return 'ok'
        if (it.attempt.correct === false) return 'ng'
        return 'current'
      }
      return { index, item, q, attempt, selected, texts, submitting, advancing, activating, sheetTop, wrong, phase, remaining, timerOn, limit, length,
        kindLabel, isLast, backHref, submitChoice, submitText, grade, next, changeModel, boxState }
    },
    template: `<div class="runner">
      <header class="runner__head">
        <div class="runner__title">
          <p class="muted small">{{ D(test.name) }}</p>
          <h1 class="page-title page-title--sm">{{ kindLabel }}<span class="muted">　{{ t('quiz.total', { n: round.items.length }) }}</span></h1>
        </div>
        <timer-ring v-if="timerOn" :remaining="remaining" :total="limit"/>
        <span v-else-if="!round.timed" class="pill pill--quiet"><icon name="clock" :size="15"/>{{ t('quiz.untimed') }}</span>
      </header>
      <ol class="answer-boxes" :aria-label="t('quiz.sheet')">
        <li v-for="(it, i) in round.items" :key="i" :class="'is-' + boxState(it, i)" :aria-current="i === index ? 'step' : null">
          <span>{{ i + 1 }}</span>
          <pen-mark v-if="boxState(it, i) === 'ok'" type="circle" :size="34" :animate="i === index"/>
          <pen-mark v-else-if="boxState(it, i) === 'ng' || boxState(it, i) === 'timeout'" type="check" :size="30" :animate="i === index"/>
        </li>
      </ol>

      <div ref="sheetTop" tabindex="-1" class="runner__sheet" :aria-label="t('quiz.qOf', { i: index + 1 })">
        <div v-if="activating" class="sheet sheet--grid preparing" role="status"><spinner/>{{ t('quiz.preparing') }}</div>
        <question-sheet v-else :key="item.qid + index" :q="q" :number="index + 1" :attempt="attempt" :interactive="phase === 'answer'"
          v-model="selected" :disabled="submitting" :mark="phase === 'correct' ? 'correct' : phase === 'wrong' ? 'wrong' : phase === 'timeout' ? 'timeout' : ''">
          <form v-if="q.kind === 'SUBJECTIVE' && phase === 'answer'" class="answer-form" @submit.prevent="submitText">
            <label :for="'ans-' + index" class="field__label">{{ t('quiz.answerBox') }}</label>
            <textarea :id="'ans-' + index" v-model="texts[item.qid]" class="answer-form__text exam" rows="7" :disabled="submitting" :aria-invalid="length > 8000 ? 'true' : null" :aria-describedby="'ans-count-' + index"></textarea>
            <p :id="'ans-count-' + index" class="small" :class="length > 8000 ? 'text-error' : 'muted'">{{ length > 8000 ? t('quiz.tooLong') : t('quiz.charCount', { n: length }) }}</p>
            <div class="actions"><button type="submit" class="btn btn--primary btn--lg" :disabled="submitting || !(texts[item.qid] || '').trim() || length > 8000">
              <spinner v-if="submitting"/>{{ submitting ? t('quiz.submitting') : t('quiz.submit') }}</button></div>
          </form>
          <div v-else-if="q.kind !== 'SUBJECTIVE' && phase === 'answer'" class="actions">
            <button type="button" class="btn btn--primary btn--lg" :disabled="!selected.length || submitting" @click="submitChoice">
              <spinner v-if="submitting"/>{{ submitting ? t('quiz.submitting') : t('quiz.submit') }}</button>
          </div>
          <div v-if="phase === 'grading'" class="grading">
            <div class="answer-text"><span class="label">{{ t('quiz.saved') }}</span><p class="saved-answer exam">{{ attempt.text }}</p></div>
            <p v-if="attempt.status === 'GRADING'" class="banner banner--info" role="status"><spinner/>{{ t('quiz.grading') }}</p>
            <template v-else>
              <p class="banner" :class="attempt.status === 'GRADING_FAILED' ? 'banner--error' : 'banner--warn'" role="status">
                <icon name="alert" :size="18"/>{{ attempt.status === 'GRADING_FAILED' ? t('quiz.gradeFail') : t('quiz.waitingGrade') }}</p>
              <div class="actions">
                <button type="button" class="btn btn--primary" @click="grade"><icon name="refresh" :size="18"/>{{ attempt.status === 'GRADING_FAILED' ? t('quiz.regrade') : t('quiz.startGrade') }}</button>
                <button type="button" class="btn btn--ghost" @click="changeModel">{{ t('quiz.changeModel') }}</button>
              </div>
            </template>
          </div>
        </question-sheet>
        <p v-if="phase === 'correct'" class="verdict verdict--ok" role="status"><b>{{ t('quiz.correct') }}</b>{{ isLast ? t('quiz.autoScore') : t('quiz.autoNext') }}</p>
      </div>

      <template v-if="phase === 'wrong' || phase === 'timeout'">
        <p class="verdict verdict--ng" role="status"><b>{{ phase === 'timeout' ? t('quiz.timeout') : t('quiz.wrong') }}</b></p>
        <attempt-review :q="q" :attempt="attempt"/>
        <chat-panel v-if="wrong" :key="wrong.id" :wrong="wrong"/>
        <div class="action-bar action-bar--sticky">
          <a class="btn btn--quiet" :href="backHref">{{ round.kind === 'NORMAL' ? t('quiz.exit') : t('quiz.exitReview') }}</a>
          <span class="grow"></span>
          <button type="button" class="btn btn--primary btn--lg" :disabled="advancing" @click="next">
            <spinner v-if="advancing"/>{{ isLast ? (round.kind === 'REDO' ? t('quiz.seeResult') : t('quiz.seeScore')) : t('quiz.nextQ') }}<icon v-if="!isLast" name="right" :size="18"/></button>
        </div>
      </template>
      <p v-else class="runner__exit"><a :href="backHref">{{ round.kind === 'NORMAL' ? t('quiz.exit') : t('quiz.exitReview') }}</a></p>
    </div>`,
  }

  /* ---------- 成绩 ---------- */
  C.ScoreView = {
    props: { test: Object, round: Object },
    emits: ['next'],
    setup(props, { emit }) {
      const s = computed(() => S.roundScore(props.round))
      const detail = ref(null)
      const mark = computed(() => s.value.accuracy >= 0.8 ? 'hanamaru' : s.value.accuracy >= 0.5 ? 'circle' : null)
      const verdict = computed(() => s.value.accuracy >= 0.8 ? 'perfect' : s.value.accuracy >= 0.5 ? 'good' : 'keep')
      const label = computed(() => props.round.kind === 'NORMAL' ? S.t('quiz.round', { n: props.round.no }) : S.t('quiz.' + (props.round.kind === 'REDO' ? 'redo' : 'practice')))
      const generating = computed(() => props.round.kind === 'NORMAL' && props.test.generation)
      const isLatest = computed(() => S.lastFinished(props.test)?.id === props.round.id)
      const result = (a) => a.status === 'TIMED_OUT' ? 'timeout' : a.correct ? 'ok' : 'ng'
      const stemLine = (qid) => S.L(S.findQuestion(qid).stem).replace(/```[\s\S]*?```/g, '').replace(/`/g, '').split('\n')[0]
      const pending = computed(() => S.pendingWrongCount(props.test))
      return { s, detail, mark, verdict, label, generating, isLatest, result, stemLine, pending, find: S.findQuestion, emitNext: () => emit('next') }
    },
    template: `<div class="score">
      <header class="page-head">
        <div><p class="muted small">{{ D(test.name) }}</p><h1 class="page-title">{{ t('score.title') }}<span class="muted">　{{ label }}</span></h1></div>
      </header>
      <section class="score__sheet sheet sheet--grid">
        <div class="score__big" :class="mark ? 'score__big--' + mark : ''">
          <pen-mark v-if="mark === 'hanamaru'" type="hanamaru" :size="190" class="score__flower" :label="t('score.' + verdict)"/>
          <span class="score__num pen-text">{{ s.correct }}<small>/{{ s.total }}</small>
            <pen-mark v-if="mark === 'circle'" type="circle" :size="210" class="score__mark" :label="t('score.' + verdict)"/></span>
        </div>
        <div class="score__side">
          <p class="score__verdict pen-text">{{ t('score.' + verdict) }}</p>
          <dl class="stats">
            <div><dt>{{ t('score.correct') }}</dt><dd>{{ s.correct }} / {{ s.total }}</dd></div>
            <div><dt>{{ t('score.accuracy') }}</dt><dd>{{ fmtPercent(s.accuracy) }}</dd></div>
            <div><dt>{{ t('score.progress') }}</dt><dd>{{ s.answered }} / {{ s.total }}</dd></div>
          </dl>
          <p v-if="round.kind === 'REDO'" class="banner" :class="s.correct ? 'banner--ok' : 'banner--warn'">{{ s.correct ? t('score.redoOk') : t('score.redoNg') }}</p>
          <p v-if="round.kind === 'PRACTICE'" class="banner banner--ok">{{ t('score.practiceDone', { a: s.correct }) }}</p>
        </div>
      </section>

      <generation-panel v-if="generating && isLatest" :test="test" compact @retry="emitNext"/>
      <div class="actions actions--wrap">
        <template v-if="round.kind === 'NORMAL'">
          <button v-if="isLatest && !generating" type="button" class="btn btn--primary btn--lg" @click="emitNext"><icon name="sparkle" :size="18"/>{{ t('score.next') }}</button>
          <a class="btn btn--ghost" :href="'#/learning/' + test.id + '/review'">{{ t('score.openReview') }}<span v-if="pending" class="count">{{ pending }}</span></a>
          <a class="btn btn--quiet" href="#/learning">{{ t('score.backToList') }}</a>
        </template>
        <a v-else class="btn btn--primary" :href="'#/learning/' + test.id + '/review'">{{ t('review.backToNote') }}</a>
      </div>

      <section>
        <h2 class="section-title">{{ t('score.detail') }}</h2>
        <ol class="ruled ruled--results">
          <li v-for="(it, i) in round.items" :key="i">
            <button type="button" class="ruled__row" @click="detail = { it, i }">
              <span class="ruled__no">{{ t('quiz.qOf', { i: i + 1 }) }}</span>
              <span class="ruled__name"><span class="ellipsis exam">{{ stemLine(it.qid) }}</span><small>{{ t('kind.' + find(it.qid).kind) }}</small></span>
              <span class="ruled__result" :class="'is-' + result(it.attempt)">
                <pen-mark :type="result(it.attempt) === 'ok' ? 'circle' : 'check'" :size="36" :animate="false"/>{{ t('score.result.' + result(it.attempt)) }}</span>
              <span class="ruled__go">{{ t('score.see') }}<icon name="right" :size="16"/></span>
            </button>
          </li>
        </ol>
      </section>
      <app-modal v-if="detail" :title="t('quiz.qOf', { i: detail.i + 1 })" wide @close="detail = null">
        <question-sheet :q="find(detail.it.qid)" :number="detail.i + 1" :attempt="detail.it.attempt" :mark="result(detail.it.attempt) === 'ok' ? 'correct' : 'wrong'"/>
        <attempt-review :q="find(detail.it.qid)" :attempt="detail.it.attempt"/>
        <template #actions><span class="grow"></span><button type="button" class="btn btn--primary" @click="detail = null">{{ t('common.close') }}</button></template>
      </app-modal>
    </div>`,
  }

  /* ---------- 测试页入口（路由：/learning/:id、/score/:roundId、/review/round/:roundId） ---------- */
  C.TestRoom = {
    setup() {
      const route = S.route
      const test = computed(() => S.testById(route.params.id))
      const settings = ref(false)
      const round = computed(() => {
        if (!test.value) return null
        if (route.params.roundId) return test.value.rounds.find(r => r.id === route.params.roundId) ?? null
        return S.activeNormal(test.value)
      })
      const last = computed(() => test.value ? S.lastFinished(test.value) : null)
      const view = computed(() => {
        if (!test.value) return 'missing'
        const r = round.value
        if (route.name === 'score') return r && r.state === 'FINISHED' ? 'score' : 'missing'
        if (route.name === 'practice') return !r ? 'missing' : r.state === 'FINISHED' ? 'score' : 'quiz'
        if (r) return 'quiz'
        if (test.value.generation) return last.value ? 'score-gen' : 'gen'
        return last.value ? 'score-last' : 'intro'
      })
      onMounted(() => {
        if (route.query.start === '1') {
          history.replaceState(null, '', '#/learning/' + route.params.id)
          if (test.value && !S.activeNormal(test.value) && !test.value.generation) settings.value = true
        }
      })
      watch(() => test.value && S.activeNormal(test.value), (active) => {
        if (active && route.name === 'score') S.go('/learning/' + test.value.id, true)
      })
      async function generate(form) {
        settings.value = false
        const ok = await S.requireModel('gen')
        if (ok) S.api.generate(test.value, form)
      }
      async function retry() {
        const g = test.value.generation
        const ok = await S.requireModel('gen')
        if (ok) S.api.generate(test.value, g?.settings ?? { mode: 'CHOICE_ONLY', difficulty: test.value.difficulty, subjectiveCount: 3 })
      }
      function finished(r) {
        if (r?.kind === 'NORMAL') S.go('/learning/' + test.value.id + '/score/' + r.id, true)
      }
      function onNext() {
        if (test.value.generation?.state === 'FAILED') retry()
        else settings.value = true
      }
      return { test, round, last, view, settings, generate, retry, finished, onNext }
    },
    template: `<div class="page room">
      <div v-if="view === 'missing'" class="empty sheet"><icon name="alert" :size="28"/><p>{{ t('notFound') }}</p><a class="btn btn--ghost" href="#/learning">{{ t('round.backToList') }}</a></div>
      <quiz-runner v-else-if="view === 'quiz'" :key="round.id" :test="test" :round="round" @finished="finished"/>
      <score-view v-else-if="view === 'score'" :key="round.id" :test="test" :round="round" @next="onNext"/>
      <score-view v-else-if="view === 'score-last' || view === 'score-gen'" :key="last.id" :test="test" :round="last" @next="onNext"/>
      <template v-else-if="view === 'gen'">
        <header class="page-head"><div><p class="muted small">{{ t('quiz.round', { n: 1 }) }}</p><h1 class="page-title">{{ D(test.name) }}</h1></div></header>
        <generation-panel :test="test" @retry="retry"/>
      </template>
      <template v-else-if="view === 'intro'">
        <header class="page-head"><div><p class="muted small"><span class="pill">{{ t('difficulty.' + test.difficulty) }}</span></p><h1 class="page-title">{{ D(test.name) }}</h1></div></header>
        <section class="sheet intro">
          <h2 class="section-title">{{ t('round.intro') }}</h2>
          <p class="muted">{{ t('round.introLead') }}</p>
          <ul class="table-list">
            <li v-for="f in test.files" :key="f.id"><span class="table-list__main"><icon name="file" :size="18"/><b>{{ D(f.path || f.name) }}</b></span><span class="table-list__num">{{ fmtBytes(f.size) }}</span></li>
          </ul>
          <div class="actions"><button type="button" class="btn btn--primary btn--lg" @click="settings = true"><icon name="play" :size="18"/>{{ t('round.startFirst') }}</button>
            <a class="btn btn--quiet" href="#/learning">{{ t('round.backToList') }}</a></div>
        </section>
      </template>
      <round-settings-dialog v-if="settings && test" :test="test" @close="settings = false" @confirm="generate"/>
    </div>`,
  }

  /* ---------- 错题本（列表） ---------- */
  const orderWrongs = (test) => [...test.wrongs].sort((a, b) => (b.roundNo ?? 0) - (a.roundNo ?? 0) || a.position - b.position)
  C.ReviewView = {
    setup() {
      const test = computed(() => S.testById(S.route.params.id))
      const filter = ref('all')
      const busy = ref(false)
      const notice = ref('')
      const items = computed(() => test.value ? orderWrongs(test.value).filter(w => filter.value === 'all' || (filter.value === 'pending' ? w.mastery === 'PENDING' : w.mastery === 'MASTERED')) : [])
      const practice = computed(() => test.value && S.activePractice(test.value))
      const practiceScore = computed(() => practice.value && S.roundScore(practice.value))
      async function start() {
        if (busy.value) return
        busy.value = true
        notice.value = ''
        const { round } = await S.api.startPractice(test.value)
        busy.value = false
        if (round) S.go('/learning/' + test.value.id + '/review/round/' + round.id)
        else notice.value = S.t('review.allMastered')
      }
      const stem = (w) => S.L(S.findQuestion(w.qid).stem).replace(/```[\s\S]*?```/g, '').trim()
      return { test, filter, busy, notice, items, practice, practiceScore, start, stem, find: S.findQuestion, pendingCount: computed(() => test.value ? S.pendingWrongCount(test.value) : 0) }
    },
    template: `<div class="page review">
      <div v-if="!test" class="empty sheet"><p>{{ t('notFound') }}</p></div>
      <template v-else>
        <header class="page-head">
          <div><p class="muted small">{{ D(test.name) }}</p><h1 class="page-title">{{ t('review.title') }}</h1><p class="muted">{{ t('review.lead') }}</p></div>
        </header>
        <section class="review__bar sheet">
          <div>
            <p class="review__summary">{{ t('review.summary', { p: pendingCount, n: test.wrongs.length }) }}</p>
            <p class="muted small">{{ t('review.startHint') }}</p>
          </div>
          <a v-if="practice" class="btn btn--primary" :href="'#/learning/' + test.id + '/review/round/' + practice.id"><icon name="play" :size="16"/>{{ t('review.resume', { a: practiceScore.answered, b: practiceScore.total }) }}</a>
          <button v-else type="button" class="btn btn--primary" :disabled="busy || !pendingCount" @click="start"><spinner v-if="busy"/><icon v-else name="target" :size="18"/>{{ busy ? t('review.preparing') : t('review.start') }}</button>
        </section>
        <p v-if="notice" class="banner banner--info" role="status">{{ notice }}</p>
        <div class="tabs" role="tablist">
          <button v-for="f in ['all', 'pending', 'mastered']" :key="f" type="button" role="tab" :aria-selected="filter === f" :class="{ 'is-on': filter === f }" @click="filter = f">{{ t('review.' + f) }}</button>
        </div>
        <div v-if="!test.wrongs.length" class="empty sheet sheet--grid"><pen-mark type="hanamaru" :size="110"/><p>{{ t('review.empty') }}</p></div>
        <ul v-else class="wrongs">
          <li v-for="w in items" :key="w.id">
            <a class="wrong-card sheet" :href="'#/learning/' + test.id + '/review/item/' + w.id">
              <span class="wrong-card__meta"><span>{{ t('review.origin', { r: w.roundNo, q: w.position }) }}</span><span class="pill" :class="'pill--' + find(w.qid).kind.toLowerCase()">{{ t('kind.' + find(w.qid).kind) }}</span></span>
              <span class="wrong-card__stem exam">{{ stem(w) }}</span>
              <span class="stamp" :class="w.mastery === 'MASTERED' ? 'stamp--done' : 'stamp--todo'">{{ w.mastery === 'MASTERED' ? t('review.mastered') : t('review.pending') }}</span>
            </a>
          </li>
          <li v-if="!items.length" class="muted">{{ t('review.allMastered') }}</li>
        </ul>
        <p class="center-link"><a href="#/learning"><icon name="left" :size="16"/>{{ t('nav.learning') }}</a></p>
      </template>
    </div>`,
  }

  /* ---------- 错题本（详情） ---------- */
  C.WrongDetailView = {
    setup() {
      const test = computed(() => S.testById(S.route.params.id))
      const wrong = computed(() => test.value?.wrongs.find(w => w.id === S.route.params.wrongId) ?? null)
      const q = computed(() => wrong.value && S.findQuestion(wrong.value.qid))
      const practice = computed(() => test.value && S.activePractice(test.value))
      const busy = ref(false)
      const noMore = ref(false)
      const nextId = computed(() => {
        const list = orderWrongs(test.value)
        const i = list.findIndex(w => w.id === wrong.value.id)
        return list[i + 1]?.id ?? null
      })
      function next() {
        if (nextId.value) S.go('/learning/' + test.value.id + '/review/item/' + nextId.value)
        else noMore.value = true
      }
      async function redo() {
        busy.value = true
        const { round } = await S.api.startPractice(test.value, wrong.value.id)
        busy.value = false
        if (round) S.go('/learning/' + test.value.id + '/review/round/' + round.id)
      }
      return { test, wrong, q, practice, busy, noMore, next, redo }
    },
    template: `<div class="page review-detail">
      <div v-if="!wrong" class="empty sheet"><p>{{ t('notFound') }}</p><a class="btn btn--ghost" href="#/learning">{{ t('round.backToList') }}</a></div>
      <template v-else>
        <header class="page-head">
          <div><p class="muted small">{{ D(test.name) }}　{{ t('review.origin', { r: wrong.roundNo, q: wrong.position }) }}</p>
            <h1 class="page-title">{{ t('review.detailTitle') }}</h1></div>
          <span class="stamp stamp--lg" :class="wrong.mastery === 'MASTERED' ? 'stamp--done' : 'stamp--todo'">{{ wrong.mastery === 'MASTERED' ? t('review.mastered') : t('review.pending') }}</span>
        </header>
        <div class="actions">
          <a v-if="practice" class="btn btn--primary" :href="'#/learning/' + test.id + '/review/round/' + practice.id"><icon name="play" :size="16"/>{{ t('review.resume', { a: practice.items.filter(i => i.attempt).length, b: practice.items.length }) }}</a>
          <button v-else-if="wrong.mastery === 'MASTERED'" type="button" class="btn btn--primary" :disabled="busy" @click="redo"><spinner v-if="busy"/><icon v-else name="refresh" :size="18"/>{{ busy ? t('review.preparing') : t('review.redo') }}</button>
          <p v-if="practice && wrong.mastery === 'MASTERED'" class="muted small">{{ t('review.practiceExists') }}</p>
        </div>
        <question-sheet :q="q" :number="wrong.position" :attempt="wrong.original" :mark="wrong.original.status === 'TIMED_OUT' ? 'timeout' : 'wrong'"/>
        <attempt-review :q="q" :attempt="wrong.original"/>
        <section class="history">
          <h2 class="section-title">{{ t('review.history') }}</h2>
          <p v-if="!wrong.history.length" class="muted">{{ t('review.noHistory') }}</p>
          <ol v-else class="ruled">
            <li v-for="(h, i) in wrong.history" :key="i">
              <details class="history__item">
                <summary class="ruled__row">
                  <span class="ruled__date">{{ fmtDate(h.at, true) }}</span>
                  <span class="ruled__name">{{ t('review.practiceKind.' + h.kind) || t('quiz.round', { n: '' }) }}</span>
                  <span class="ruled__result" :class="h.attempt.correct ? 'is-ok' : 'is-ng'"><pen-mark :type="h.attempt.correct ? 'circle' : 'check'" :size="34" :animate="false"/>{{ h.attempt.correct ? t('score.result.ok') : t('score.result.ng') }}</span>
                  <span class="ruled__go">{{ t('review.showReview') }}<icon name="right" :size="16"/></span>
                </summary>
                <attempt-review :q="q" :attempt="h.attempt"/>
              </details>
            </li>
          </ol>
        </section>
        <chat-panel :key="wrong.id" :wrong="wrong"/>
        <div class="action-bar">
          <a class="btn btn--quiet" :href="'#/learning/' + test.id + '/review'"><icon name="left" :size="16"/>{{ t('review.backToNote') }}</a>
          <span class="grow"></span>
          <span v-if="noMore" class="muted small" role="status">{{ t('review.noMore') }}</span>
          <button type="button" class="btn btn--ghost" @click="next">{{ t('review.nextWrong') }}<icon name="right" :size="16"/></button>
        </div>
      </template>
    </div>`,
  }
})()
