export const USER_WORKFLOW = 'USER_WORKFLOW';

export const WORKFLOW_TOPICS = [
  'Development', 'Testing', 'Review', 'Git / Commit', 'Other', 'Learned from your usage',
] as const;

export type WorkflowTopic = typeof WORKFLOW_TOPICS[number];
export type WorkflowSection = { topic: WorkflowTopic; steps: string[] };

export function emptyWorkflow(): WorkflowSection[] {
  return WORKFLOW_TOPICS.map((topic) => ({ topic, steps: [] }));
}

export function isWorkflowStep(step: unknown): step is string {
  return typeof step === 'string' && step.trim() !== '' && !/[\r\n]/.test(step);
}

export function isWorkflowSections(value: unknown): value is WorkflowSection[] {
  return Array.isArray(value) && value.length === WORKFLOW_TOPICS.length
    && WORKFLOW_TOPICS.every((topic, index) => {
      const section = value[index];
      return section?.topic === topic && Array.isArray(section.steps)
        && section.steps.every(isWorkflowStep);
    });
}

export function defaultWorkflow(): WorkflowSection[] {
  const sections = emptyWorkflow();
  sections[0].steps.push('Read the relevant project files and follow the existing conventions.');
  sections[1].steps.push('Run the relevant tests and checks for the changes.');
  sections[2].steps.push('Review the changes against the task requirements.');
  return sections;
}
