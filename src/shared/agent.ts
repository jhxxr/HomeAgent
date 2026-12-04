export const MACHINE_SCOPES = ['read', 'write', 'execute', 'git'] as const;
export const SCOPES = MACHINE_SCOPES;
export const BINDING_MODES = ['bound_projects', 'none'] as const;
export type BindingMode = typeof BINDING_MODES[number];
