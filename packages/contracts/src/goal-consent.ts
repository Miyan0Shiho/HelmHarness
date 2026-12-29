/** A model proposal to start, redirect or re-arm autonomous work needs fresh consent. */
export function needsGoalConsent(toolName: string, input: unknown): boolean {
  if (toolName === 'create_goal') return true;
  if (toolName !== 'update_goal' || !input || typeof input !== 'object') return false;
  const action = Reflect.get(input, 'action');
  return action === 'resume' || action === 'edit';
}
