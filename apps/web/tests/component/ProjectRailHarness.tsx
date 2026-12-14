import React, { useState } from 'react';
import type { ChatSessionSummary, ProjectSummary } from '@git-agent-harness/contracts';
import { ProjectRail } from '../../src/components/ProjectRail.js';

/** Test harness: mounts ProjectRail with a switchable current project. */
export function ProjectRailHarness({ profiles, sessions, initialProfile }: {
  profiles: ProjectSummary[];
  sessions: ChatSessionSummary[];
  initialProfile: string;
}) {
  const [profile, setProfile] = useState(initialProfile);
  return (
    <div>
      <button type="button" onClick={() => setProfile('other')}>switch project</button>
      <ProjectRail
        profiles={profiles}
        currentProfile={profile}
        sessions={profile === initialProfile ? sessions : []}
        selectedSessionId={null}
        onSelect={() => {}}
        onSessionSelect={() => {}}
        sessionsError={false}
        onRetrySessions={() => {}}
        onProjectAdded={() => {}}
      />
    </div>
  );
}
