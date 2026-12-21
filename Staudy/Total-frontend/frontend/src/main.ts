import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import App from './App.vue'
import { guardedPath, pendingActivity, readSession, session, sessionExpired } from './accounts/api'
import { deferExpiredLogin, installSessionActivity } from './accounts/sessionActivity'
import CredentialForm from './views/CredentialForm.vue'
import AdminUsers from './views/AdminUsers.vue'
import AdminInvitations from './views/AdminInvitations.vue'
import AdminFeedback from './views/AdminFeedback.vue'
import UserFeedback from './views/UserFeedback.vue'
import ModelIntro from './views/ModelIntro.vue'
import EnvironmentCheck from './views/EnvironmentCheck.vue'
import StudyHome from './views/StudyHome.vue'
import UploadDraft from './views/UploadDraft.vue'
import StorageManagement from './views/StorageManagement.vue'
import StudyList from './views/StudyList.vue'
import StudyDetail from './views/StudyDetail.vue'
import StudyHistory from './views/StudyHistory.vue'
import TodayReview from './views/TodayReview.vue'
import StudyReview from './views/StudyReview.vue'
import './styles.css'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: CredentialForm },
    { path: '/login', component: CredentialForm },
    { path: '/register', component: CredentialForm },
    { path: '/change-password', component: CredentialForm },
    { path: '/admin/users', component: AdminUsers },
    { path: '/admin/invitations', component: AdminInvitations },
    { path: '/admin/feedback', component: AdminFeedback },
    { path: '/model-intro', component: ModelIntro },
    { path: '/home', component: StudyHome },
    { path: '/feedback', component: UserFeedback },
    { path: '/new-test', component: UploadDraft },
    { path: '/storage', component: StorageManagement },
    { path: '/learning', component: StudyList },
    { path: '/learning/:id', component: StudyDetail },
    { path: '/learning/:id/history', component: StudyHistory },
    { path: '/today-review', component: TodayReview },
    { path: '/learning/:id/score/:scoreId', component: StudyDetail },
    { path: '/learning/:id/review', component: StudyReview },
    { path: '/learning/:id/review/item/:wrongId', component: StudyReview },
    { path: '/learning/:id/review/round/:roundId', component: StudyDetail },
    { path: '/environment', component: EnvironmentCheck },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

const tabReady = installSessionActivity(router)

router.beforeEach(async (to) => {
  if (to.path === '/environment') return true
  try {
    await tabReady
    await pendingActivity()?.catch(() => undefined)
    if (sessionExpired.value && session.value?.user) return false
    const current = session.value ?? await readSession()
    if (!current.user && deferExpiredLogin(to.path)) return true
    const target = guardedPath(to.path, current.user)
    return target === to.path || { path: target, replace: true }
  } catch {
    if (!session.value) await readSession().catch(() => undefined)
    return true
  }
})

createApp(App).use(router).mount('#app')
