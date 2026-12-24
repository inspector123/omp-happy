/**
 * Native (iOS/Android) impl: decrypted attachments become real files in the
 * app cache so expo-video can stream them. Save on Android writes the file to
 * the device: images and videos to DCIM (gallery), audio to Music, anything
 * else to a folder the user picks once. iOS keeps the share sheet, which is
 * where Save to Photos/Files lives. Web counterpart: attachmentFile.web.ts.
 */
import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';

/**
 * Write decrypted bytes under the cache, keyed by the server ref so repeated
 * opens reuse the file, and named after the original file so shares keep it.
 */
export async function writeAttachmentFile(ref: string, bytes: Uint8Array, name: string, _mimeType: string): Promise<string> {
    const refKey = (ref.split('/').pop() ?? ref).replace(/\.enc$/, '').replace(/[^A-Za-z0-9_-]/g, '_');
    const directory = new Directory(Paths.cache, 'happy-media', refKey);
    directory.create({ intermediates: true, idempotent: true });
    const file = new File(directory, name.replace(/[/\\]/g, '_') || 'attachment');
    if (!file.exists || file.size !== bytes.length) {
        file.write(bytes);
    }
    return file.uri;
}

// Remembers the folder picked for non-media downloads; the picker takes a
// persistable grant, so the same folder keeps working across app restarts.
const downloadFolderRecord = new File(Paths.document, 'download-folder-uri.txt');

async function pickDownloadFolder(): Promise<Directory> {
    const directory = await Directory.pickDirectoryAsync();
    downloadFolderRecord.write(directory.uri);
    return directory;
}

async function writeToDownloadFolder(source: File, name: string, mimeType: string): Promise<string> {
    const bytes = await source.bytes();
    const saved = downloadFolderRecord.exists ? downloadFolderRecord.textSync().trim() : '';
    let directory = saved ? new Directory(saved) : await pickDownloadFolder();
    try {
        directory.createFile(name, mimeType).write(bytes);
    } catch {
        // Grant revoked or folder deleted: ask once more.
        directory = await pickDownloadFolder();
        directory.createFile(name, mimeType).write(bytes);
    }
    return decodeURIComponent(directory.uri.split('%3A').pop() ?? 'the chosen folder');
}

/**
 * Save the decrypted file onto the device. Returns where it went, for a
 * confirmation message, or null when the platform UI already confirms it.
 */
export async function saveAttachmentFile(uri: string, name: string, mimeType: string): Promise<string | null> {
    if (Platform.OS === 'android') {
        if (/^(image|video|audio)\//.test(mimeType)) {
            await MediaLibrary.createAssetAsync(uri);
            return mimeType.startsWith('audio/') ? 'Music' : 'your gallery (DCIM)';
        }
        return writeToDownloadFolder(new File(uri), name, mimeType);
    }
    if (!(await Sharing.isAvailableAsync())) {
        throw new Error('Sharing is not available on this device');
    }
    await Sharing.shareAsync(uri, { mimeType, dialogTitle: name });
    return null;
}
