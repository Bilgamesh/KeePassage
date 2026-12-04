import { readFile, writeFile } from 'atomically';
import {
  Clipboard,
  FileOpenDialog,
  FileSaveDialog,
  MessageBox,
  type Window
} from 'gui';
import { toString as qrCodeToString } from 'qrcode';
import type { Accessor } from 'solid-js';
import { navigator } from '#/app';
import { DATABASE_EXTENSION } from '#/data/constants';
import { t } from '#/data/i18n';
import {
  appSettings,
  selectedDbPath,
  selectedEntry,
  setSelectedDbPath,
  setUnlockedDbIndex,
  unlockedDbIndex
} from '#/data/shared-state';
import { render } from '#/renderer';
import type { DbFile, Entry } from '#/schemas/database-schema';
import type { YubiKey } from '#/schemas/yubikey-schema';
import { updateSettings } from '#/service/config';
import {
  addDatabase,
  getMatchingKey,
  loadDatabase,
  saveDatabase,
  unlockDatabase
} from '#/service/lib/database/database-client';
import { decrypt, encrypt } from '#/service/yubikey';
import { csvToJson, jsonToCsv } from '#/utils/csv';
import { showError } from '#/utils/message-box';
import { QRCode } from '#/views/components/qrcode';
import { requestEntry } from '#/views/pages/entry';
import { requestPin } from '#/views/pages/pinentry';
import { requestTouch } from '#/views/pages/touch';
import { MainWindow } from '#/views/windows/main';
import { QrCodeWindow } from '#/views/windows/qr-code';

async function openDatabase(window: Window, path: string) {
  const previousPath = selectedDbPath();
  setSelectedDbPath(path);
  const dbFile = await loadDatabase(path);
  const key = await getMatchingKey(dbFile, 1000);
  if (!key) {
    showInvalidKeyError({ window, dbFile });
    return;
  }

  const pin = await requestPin(navigator, key.serial);
  if (!pin) {
    setSelectedDbPath(previousPath);
    navigator.pop();
    return;
  }
  try {
    const signal = requestTouch(navigator);
    const index = await unlockDatabase(
      dbFile,
      {
        encryptedIndexKey: key.encryptedIndexKey,
        publicKey: key.publicKey,
        slot: key.slot,
        pin
      },
      { signal }
    );
    setUnlockedDbIndex({ ...index });
    navigator.replace({
      from: ['TOUCH', 'PINENTRY'],
      to: 'DB_INDEX'
    });
  } catch (err) {
    console.error(`Failed to open database: ${err}`);
    if (!(err instanceof DOMException) || err.name !== 'AbortError')
      showError(window, err);
    setSelectedDbPath(previousPath);
    navigator.replace({
      from: ['TOUCH', 'PINENTRY'],
      to: 'WELCOME'
    });
  }
  await updateSettings((settings) => {
    const index = settings.recent.indexOf(path);
    if (index === -1) settings.recent.unshift(path);
    else settings.recent.unshift(settings.recent.splice(index, 1)[0]!);
    return settings;
  });
}

async function saveNewDatabase(options: {
  window: Window;
  mainWindow: Window;
  selectedKeys: Accessor<YubiKey[]>;
  dbName: Accessor<string>;
  description: Accessor<string>;
}) {
  const { dbName, description, mainWindow, selectedKeys, window } = options;

  const uniqueSerials = () => [...new Set(selectedKeys().map((k) => k.serial))];

  if (uniqueSerials().length === 1) {
    const msgBox = MessageBox.create();
    msgBox.setTitle(t('backupRequired'));
    msgBox.setType('warning');
    msgBox.setText(t('youHaveOnlySelected1'));
    msgBox.addButton(t('cancel'), -1);
    msgBox.addButton(t('continueWithoutBak'), 1);
    if (msgBox.runForWindow(window) !== 1) return;
  }

  const dialog = FileSaveDialog.create();
  dialog.setFilename(dbName());
  dialog.setFilters([
    {
      description: t('keepassageDb'),
      extensions: [DATABASE_EXTENSION]
    }
  ]);

  if (dialog.runForWindow(window)) {
    const path = dialog.getResult();
    await addDatabase({
      keys: selectedKeys(),
      name: dbName(),
      description: description(),
      path
    });
    await updateSettings((settings) => {
      const index = settings.recent.indexOf(path);
      if (index !== -1) settings.recent.splice(index, 1);
      settings.recent.unshift(path);
      return settings;
    });
    window.close();
    mainWindow.activate();
  }
}

async function getPassword(options: {
  entry: Entry;
  window: Window;
  pin?: string;
  touchLabel?: string;
}) {
  const { entry, window } = options;
  const path = selectedDbPath();
  const dbFile = await loadDatabase(path);
  const key = await getMatchingKey(dbFile, 1000);
  if (!key) return showInvalidKeyError({ dbFile, window });
  const pin =
    options.pin ?? (await requestPin(navigator, key.serial, entry.title));
  if (!pin) {
    navigator.replace({
      from: ['TOUCH', 'PINENTRY'],
      to: 'DB_INDEX'
    });
    return null;
  }
  try {
    const signal = requestTouch(navigator, options.touchLabel);
    const { password } = await decrypt(
      entry.encryptedPayloads[key.index]!,
      pin,
      key.publicKey,
      key.slot,
      { signal }
    );
    return password;
  } catch (err) {
    console.error(`Failed to decrypt password: ${err}`);
    if (!(err instanceof DOMException) || err.name !== 'AbortError')
      showError(window, err);
    return null;
  }
}

async function addNewEntry() {
  const entry = await requestEntry();
  navigator.replace({
    from: 'ENTRY',
    to: 'DB_INDEX'
  });
  if (entry) {
    setUnlockedDbIndex((db) => {
      db?.secrets.push(entry);
      return { ...db! };
    });
    saveDatabase({
      db: unlockedDbIndex()!,
      path: selectedDbPath()
    });
  }
}

async function editEntry(window: Window) {
  const entry = selectedEntry();
  if (!entry)
    return showError(window, t('pleaseSelectEntryToEdit'), {
      title: t('entryNotSelected')
    });
  const password = await getPassword({ entry, window });
  if (password === null)
    return navigator.replace({
      from: ['PINENTRY', 'TOUCH'],
      to: 'DB_INDEX'
    });
  const newEntry = await requestEntry(password, entry);
  navigator.replace({
    from: 'ENTRY',
    to: 'DB_INDEX'
  });
  if (!newEntry) return;
  const db = unlockedDbIndex()!;
  const index = db.secrets.indexOf(entry);
  db.secrets[index] = newEntry;
  setUnlockedDbIndex({ ...db });
  const path = selectedDbPath();
  saveDatabase({ db, path });
}

async function deleteEntry(window: Window) {
  const entry = selectedEntry();
  if (!entry)
    return showError(window, t('pleaseSelectEntryToDelete'), {
      title: t('entryNotSelected')
    });
  const db = unlockedDbIndex()!;
  const index = db.secrets.indexOf(entry);
  if (index === -1)
    return showError(window, t('cannotDeleteEntryDoesNotExist'), {
      title: t('entryNotSelected')
    });
  const msgBox = MessageBox.create();
  msgBox.setTitle(t('deleteEntry'));
  msgBox.setText(`${t('areYouSureDeleteEntry')} ${entry.title}?`);
  msgBox.setType('warning');
  msgBox.addButton(t('delete'), 1);
  msgBox.addButton(t('cancel'), -1);
  if (msgBox.runForWindow(window) !== -1) {
    db.secrets.splice(index, 1);
    setUnlockedDbIndex({ ...db });
    const path = selectedDbPath();
    saveDatabase({ db, path });
  }
}

function copyUsername() {
  const entry = selectedEntry();
  if (entry) Clipboard.get().setText(entry?.username);
}

async function copyPassword(window: Window) {
  const entry = selectedEntry();
  if (entry) {
    const password = await getPassword({ entry, window });
    navigator.replace({
      from: ['PINENTRY', 'TOUCH'],
      to: 'DB_INDEX'
    });
    if (password) {
      Clipboard.get().setText(password);
      triggerClipboardCleanup();
    }
  }
}

async function showQrCode(window: Window) {
  const entry = selectedEntry();
  if (entry) {
    const password = await getPassword({ entry, window });
    navigator.replace({
      from: ['PINENTRY', 'TOUCH'],
      to: 'DB_INDEX'
    });
    if (password) {
      const code = await qrCodeToString(password);
      const window = QrCodeWindow({
        title: `${entry.title} - ${t('password')}`
      });
      render(() => QRCode({ code, window }), window);
      window.fitSize();
      window.activate();
    }
  }
}

function copyUrl() {
  const entry = selectedEntry();
  if (entry) Clipboard.get().setText(entry?.url);
}

let clipboardTimeout: NodeJS.Timeout | null = null;
let secondsSinceInactive = 0;

function refreshDbLock() {
  const isMinimised = MainWindow().isMinimized() || false;
  const isActive = MainWindow().isActive() || false;

  if (!isActive && unlockedDbIndex() !== null) secondsSinceInactive++;
  else secondsSinceInactive = 0;

  if (isMinimised && appSettings().dbMinimiseLock) {
    setUnlockedDbIndex(null);
    setSelectedDbPath('');
    navigator.replace({ to: 'WELCOME' });
  }

  if (
    !isActive &&
    appSettings().dbTimeout !== null &&
    secondsSinceInactive >= appSettings().dbTimeout!
  ) {
    setUnlockedDbIndex(null);
    setSelectedDbPath('');
    navigator.replace({ to: 'WELCOME' });
  }
}

setInterval(refreshDbLock, 1000);

function triggerClipboardCleanup() {
  if (clipboardTimeout) {
    clearTimeout(clipboardTimeout);
    clipboardTimeout = null;
  }
  if (appSettings().clipboardTimout !== null && clipboardTimeout === null) {
    const pw = Clipboard.get().getText();
    clipboardTimeout = setTimeout(() => {
      if (pw === Clipboard.get().getText()) Clipboard.get().clear();
    }, appSettings().clipboardTimout! * 1000);
  }
}

async function exportDatabase(window: Window) {
  const { name, secrets } = unlockedDbIndex() ?? { name: null, secrets: null };
  if (!name) return;
  const dialog = FileSaveDialog.create();
  dialog.setFilename(name);
  dialog.setFilters([
    {
      description: t('exportedDb'),
      extensions: ['csv']
    }
  ]);

  type Export = Omit<Entry, 'encryptedPayloads'> & { password: string };

  const exports: Export[] = [];

  const path = selectedDbPath();
  const dbFile = await loadDatabase(path);
  const key = await getMatchingKey(dbFile, 1000);
  if (!key) return showInvalidKeyError({ dbFile, window });
  const pin = await requestPin(navigator, key.serial, null, t('exportDb'));

  for (const [i, entry] of secrets.entries()) {
    if (!pin)
      return navigator.replace({
        from: ['TOUCH', 'PINENTRY'],
        to: 'DB_INDEX'
      });

    const password = await getPassword({
      window,
      entry,
      pin,
      touchLabel: `${t('separateConfirmationRequired')}\n\n${i + 1}/${secrets.length}`
    });

    if (password === null)
      return navigator.replace({
        from: ['PINENTRY', 'TOUCH'],
        to: 'DB_INDEX'
      });

    exports.push({
      title: entry.title,
      url: entry.url,
      username: entry.username,
      modified: entry.modified,
      password,
      tags: entry.tags,
      notes: entry.notes
    });
  }

  if (dialog.runForWindow(window)) {
    let path = dialog.getResult();
    if (!path.endsWith('.csv')) path += '.csv';

    const csv = jsonToCsv({ exports });
    await writeFile(path, csv);
  }

  navigator.replace({
    from: ['PINENTRY', 'TOUCH'],
    to: 'DB_INDEX'
  });
}

async function importDatabase(window: Window) {
  try {
    const dialog = FileOpenDialog.create();
    dialog.setFilters([
      {
        description: t('exportedDb'),
        extensions: ['csv']
      }
    ]);
    if (dialog.runForWindow(window)) {
      const path = dialog.getResult();
      const csv = await readFile(path, 'utf-8');
      const { exports } = csvToJson(csv);

      const entries: Entry[] = [];

      for (const data of exports) {
        const encryptedPayloads: string[] = [];
        for (const key of unlockedDbIndex()?.keys ?? [])
          encryptedPayloads.push(
            await encrypt({ password: data.password }, key.publicKey)
          );
        entries.push({
          encryptedPayloads,
          modified: data.modified,
          notes: data.notes,
          tags: data.tags,
          title: data.title,
          url: data.url,
          username: data.username
        });
      }
      setUnlockedDbIndex((db) => {
        db?.secrets.push(...entries);
        return { ...db! };
      });
      saveDatabase({
        db: unlockedDbIndex()!,
        path: selectedDbPath()
      });
    }
  } catch (err) {
    if (err instanceof Error)
      showError(window, err.message, { title: t('error') });
  }
}

function showInvalidKeyError(options: { window: Window; dbFile: DbFile }) {
  showError(
    options.window,
    `${t('pleaseConnectCorrectKey')}:\n${options.dbFile.s.map((s) => s.serial).join(', ')}`,
    {
      title: t('keyNotConnected')
    }
  );
  return null;
}

export {
  addNewEntry,
  copyPassword,
  copyUrl,
  copyUsername,
  deleteEntry,
  editEntry,
  exportDatabase,
  getPassword,
  importDatabase,
  openDatabase,
  refreshDbLock,
  saveNewDatabase,
  showQrCode
};
