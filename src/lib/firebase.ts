import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile as updateAuthProfile,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import type { UserProfile } from '../types/career';

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  firestoreDatabaseId?: string;
}

const configModules = import.meta.glob<
  { default?: Partial<FirebaseAppletConfig> } & Partial<FirebaseAppletConfig>
>('../../firebase-applet-config.json', { eager: true });
const rawConfigModule = configModules['../../firebase-applet-config.json'];
const localConfig: Partial<FirebaseAppletConfig> =
  rawConfigModule?.default ?? rawConfigModule ?? {};

const firebaseConfig: FirebaseAppletConfig = {
  apiKey: localConfig.apiKey || import.meta.env.VITE_FIREBASE_API_KEY || '',
  authDomain:
    localConfig.authDomain ||
    import.meta.env.VITE_FIREBASE_AUTH_DOMAIN ||
    'gen-lang-client-0542674746.firebaseapp.com',
  projectId:
    localConfig.projectId ||
    import.meta.env.VITE_FIREBASE_PROJECT_ID ||
    'gen-lang-client-0542674746',
  storageBucket:
    localConfig.storageBucket ||
    import.meta.env.VITE_FIREBASE_STORAGE_BUCKET ||
    'gen-lang-client-0542674746.firebasestorage.app',
  messagingSenderId:
    localConfig.messagingSenderId ||
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
    '161638084763',
  appId:
    localConfig.appId ||
    import.meta.env.VITE_FIREBASE_APP_ID ||
    '1:161638084763:web:d3804f65e1305e2a13563e',
  firestoreDatabaseId:
    localConfig.firestoreDatabaseId ||
    import.meta.env.VITE_FIREBASE_DATABASE_ID ||
    'ai-studio-careerpilotai-0397542b-28f3-4143-a940-b85aac575024',
};

if (!firebaseConfig.apiKey) {
  console.error(
    'Firebase API key is missing. Set VITE_FIREBASE_API_KEY in your environment variables (e.g. Netlify Site settings > Environment variables).'
  );
}

const app = initializeApp(firebaseConfig);

function createFirestoreClient(): Firestore {
  try {
    return firebaseConfig.firestoreDatabaseId
      ? initializeFirestore(
          app,
          { experimentalForceLongPolling: true },
          firebaseConfig.firestoreDatabaseId
        )
      : initializeFirestore(app, { experimentalForceLongPolling: true });
  } catch {
    return firebaseConfig.firestoreDatabaseId
      ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
      : getFirestore(app);
  }
}

export const db = createFirestoreClient();
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export async function signInWithGooglePopup(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signInWithEmailPassword(email: string, password: string): Promise<User> {
  const result = await signInWithEmailAndPassword(auth, email.trim(), password);
  return result.user;
}

export async function signUpWithEmailPassword(
  name: string,
  email: string,
  password: string
): Promise<User> {
  const result = await createUserWithEmailAndPassword(auth, email.trim(), password);
  const cleanName = name.trim();
  if (cleanName) {
    await updateAuthProfile(result.user, { displayName: cleanName });
  }
  await sendEmailVerification(result.user);
  return result.user;
}

export async function sendVerificationEmail(user: User): Promise<void> {
  await sendEmailVerification(user);
}

export async function refreshAuthUser(user: User): Promise<boolean> {
  await user.reload();
  await user.getIdToken(true);
  return user.emailVerified;
}

export async function resetPasswordEmail(email: string): Promise<void> {
  await sendPasswordResetEmail(auth, email.trim());
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

function clampStr(val: string | undefined | null, maxLen: number, fallback = ''): string {
  const clean = (val ?? fallback).trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

export interface StoredUserProfile extends UserProfile {
  uid: string;
  photoUrl: string;
}

export function sanitizeProfileForFirestore(
  uid: string,
  profile: UserProfile & { photoUrl?: string }
) {
  const rawEmail = clampStr(profile.email, 254);
  const safeEmail =
    rawEmail.length >= 3
      ? rawEmail
      : clampStr(auth.currentUser?.email, 254, 'user@example.com') || 'user@example.com';

  const rawName = clampStr(profile.name, 120);
  const safeName =
    rawName.length >= 1
      ? rawName
      : clampStr(auth.currentUser?.displayName, 120, 'CareerPilot Member') || 'CareerPilot Member';

  return {
    uid: clampStr(uid, 128),
    email: safeEmail,
    name: safeName,
    phone: clampStr(profile.phone, 40),
    location: clampStr(profile.location, 120),
    currentRole: clampStr(profile.currentRole, 120),
    targetRole: clampStr(profile.targetRole, 120),
    experienceYears: clampStr(profile.experienceYears, 60),
    skills: clampStr(profile.skills, 1000),
    experienceSummary: clampStr(profile.experienceSummary, 3000),
    education: clampStr(profile.education, 300),
    languages: clampStr(profile.languages, 200),
    portfolioUrl: clampStr(profile.portfolioUrl, 300),
    linkedinUrl: clampStr(profile.linkedinUrl, 300),
    githubUrl: clampStr(profile.githubUrl, 300),
    photoUrl: clampStr(profile.photoUrl, 500),
  };
}

export async function loadOrCreateUserProfile(
  user: User,
  defaults: UserProfile
): Promise<StoredUserProfile> {
  const docPath = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      return {
        uid: user.uid,
        email: String(data.email || user.email || defaults.email),
        name: String(data.name || user.displayName || defaults.name),
        phone: String(data.phone ?? ''),
        location: String(data.location ?? ''),
        currentRole: String(data.currentRole ?? defaults.currentRole),
        targetRole: String(data.targetRole ?? defaults.targetRole),
        experienceYears: String(data.experienceYears ?? defaults.experienceYears),
        skills: String(data.skills ?? defaults.skills),
        experienceSummary: String(data.experienceSummary ?? defaults.experienceSummary),
        education: String(data.education ?? defaults.education),
        languages: String(data.languages ?? defaults.languages),
        portfolioUrl: String(data.portfolioUrl ?? ''),
        linkedinUrl: String(data.linkedinUrl ?? ''),
        githubUrl: String(data.githubUrl ?? ''),
        photoUrl: String(data.photoUrl ?? user.photoURL ?? ''),
      };
    }

    const initialPayload = sanitizeProfileForFirestore(user.uid, {
      ...defaults,
      name: user.displayName || defaults.name,
      email: user.email || defaults.email,
      photoUrl: user.photoURL || '',
    });

    await setDoc(ref, {
      ...initialPayload,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return initialPayload;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }
}

export async function saveUserProfileToFirestore(
  uid: string,
  profile: UserProfile & { photoUrl?: string }
): Promise<StoredUserProfile> {
  const docPath = `users/${uid}`;
  const ref = doc(db, 'users', uid);
  const sanitized = sanitizeProfileForFirestore(uid, profile);
  const { uid: _uid, ...updatableFields } = sanitized;

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ...sanitized,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        ...updatableFields,
        updatedAt: serverTimestamp(),
      });
    }
    return sanitized;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }
}

export interface WorkspaceCloudPayload {
  skills: Array<{ name: string; score: number; benchmark: number }>;
  roadmapRole: string;
  roadmapMonths: number;
  roadmapOverview: string;
  roadmapPhases: Array<{
    phaseNumber: number;
    title: string;
    durationLabel: string;
    focus: string;
    deliverables: string[];
    resources: string[];
    capstoneProject: string;
    completed?: boolean;
    completedDeliverables?: number[];
  }>;
  interviewHistory: Array<{
    id: string;
    role: string;
    difficulty: string;
    avgScore: number;
    answeredCount: number;
    totalCount: number;
    completedAt: string;
  }>;
}

export async function loadWorkspaceFromFirestore(
  uid: string
): Promise<WorkspaceCloudPayload | null> {
  const docPath = `users/${uid}/workspace/current`;
  const ref = doc(db, 'users', uid, 'workspace', 'current');
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    return {
      skills: Array.isArray(data.skills) ? (data.skills as WorkspaceCloudPayload['skills']) : [],
      roadmapRole: String(data.roadmapRole ?? ''),
      roadmapMonths: Number(data.roadmapMonths ?? 4),
      roadmapOverview: String(data.roadmapOverview ?? ''),
      roadmapPhases: Array.isArray(data.roadmapPhases)
        ? (data.roadmapPhases as WorkspaceCloudPayload['roadmapPhases'])
        : [],
      interviewHistory: Array.isArray(data.interviewHistory)
        ? (data.interviewHistory as WorkspaceCloudPayload['interviewHistory'])
        : [],
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }
}

export async function saveWorkspaceToFirestore(
  uid: string,
  payload: WorkspaceCloudPayload
): Promise<void> {
  const docPath = `users/${uid}/workspace/current`;
  const ref = doc(db, 'users', uid, 'workspace', 'current');
  const clampedPayload = {
    uid: clampStr(uid, 128),
    skills: payload.skills.slice(0, 30),
    roadmapRole: clampStr(payload.roadmapRole, 140),
    roadmapMonths: Math.min(Math.max(Math.round(payload.roadmapMonths) || 4, 1), 12),
    roadmapOverview: clampStr(payload.roadmapOverview, 1000),
    roadmapPhases: payload.roadmapPhases.slice(0, 12),
    interviewHistory: payload.interviewHistory.slice(0, 20),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ...clampedPayload,
        updatedAt: serverTimestamp(),
      });
    } else {
      const { uid: _uid, ...updatable } = clampedPayload;
      await updateDoc(ref, {
        ...updatable,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

