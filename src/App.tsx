import React from 'react';
import { Loader2 } from 'lucide-react';
import { WorkspaceProvider, useWorkspace } from './context/WorkspaceContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginPage } from './components/LoginPage';
import { Layout } from './components/Layout';
import { OverviewPage } from './components/OverviewPage';
import { CareerCoachPage } from './components/CareerCoachPage';
import { ResumeStudioPage } from './components/ResumeStudioPage';
import { MockInterviewPage } from './components/MockInterviewPage';
import { CareerExplorerPage } from './components/CareerExplorerPage';
import { RoadmapPage } from './components/RoadmapPage';
import { SkillAnalyticsPage } from './components/SkillAnalyticsPage';
import { ProfileSettingsPage } from './components/ProfileSettingsPage';

function WorkspaceContent() {
  const { activeTab } = useWorkspace();

  switch (activeTab) {
    case 'overview':
      return <OverviewPage />;
    case 'coach':
      return <CareerCoachPage />;
    case 'resume':
      return <ResumeStudioPage />;
    case 'interview':
      return <MockInterviewPage />;
    case 'career':
      return <CareerExplorerPage />;
    case 'roadmap':
      return <RoadmapPage />;
    case 'analytics':
      return <SkillAnalyticsPage />;
    case 'profile':
      return <ProfileSettingsPage />;
    default:
      return <OverviewPage />;
  }
}

function AuthGate() {
  const { authReady, authUser, emailVerified, profileLoading } = useWorkspace();

  if (!authReady || (authUser && emailVerified && profileLoading)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f2fbf9] dark:bg-[#061116]">
        <div className="flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
          <Loader2 className="w-4 h-4 animate-spin text-teal-600 dark:text-teal-400" />
          <span>Loading your CareerPilot workspace...</span>
        </div>
      </div>
    );
  }

  if (!authUser || !emailVerified) {
    return <LoginPage />;
  }

  return (
    <Layout>
      <WorkspaceContent />
    </Layout>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <WorkspaceProvider>
        <AuthGate />
      </WorkspaceProvider>
    </ErrorBoundary>
  );
}
