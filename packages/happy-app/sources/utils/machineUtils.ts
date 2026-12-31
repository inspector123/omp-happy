import type { Machine } from '@/sync/storageTypes';

export function isMachineOnline(machine: Machine): boolean {
    // Use the active flag directly, no timeout checks
    return machine.active;
}

export function machineDisplayName(machine: Machine): string {
    return machine.metadata?.displayName || machine.metadata?.host || machine.id;
}

/** Login and host name, such as `vance@mac`. Tells apart computers with the same or a custom name. */
export function machineAccount(machine: Machine): string | undefined {
    if (!machine.metadata) return undefined;
    const user = machine.metadata.homeDir.split(/[\\/]/).filter(Boolean).pop();
    return user ? `${user}@${machine.metadata.host}` : machine.metadata.host;
}