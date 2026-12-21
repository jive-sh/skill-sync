/** A socket is authenticated as this exact machine. Never parse a machine back out of a workflow ID. */
export const machineId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const workflowId = (machine: string, name: string) => machine + '-' + slug(name);
