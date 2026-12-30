import { deleteDB, openDB, type IDBPDatabase } from 'idb';
import type {
	Attachment,
	DatabaseSnapshot,
	ExpenseCategory,
	Settings,
} from '@/domain/types';
import { defaultSettings } from '@/domain/defaults';
import { BUILT_IN_CATEGORIES } from '@/tax/nl/categories';
import { nowTimestamp } from '@/core/id';
import {
	SCHEMA_VERSION,
	type CollectionMap,
	type CollectionName,
	type DataStore,
} from './DataStore';

const DB_NAME = 'qwartal';
/** The app's name until November 2026; books entered then live under it. */
const LEGACY_DB_NAME = 'ledgerly';

const COLLECTIONS: CollectionName[] = [
	'contacts',
	'invoices',
	'expenses',
	'assets',
	'mileage',
	'hours',
	'bankTransactions',
	'filedVatReturns',
	'categories',
];

const META_STORE = 'settings';
const ATTACHMENT_STORE = 'attachments';
/** Kept beside the settings record once the legacy database has been dealt with. */
const LEGACY_MARKER = { id: 'legacy-import-done' };

/**
 * IndexedDB implementation. Everything — including receipt scans — lives in the
 * browser profile of this device. Nothing leaves it except the receipt images
 * you explicitly send to the AI scanner.
 *
 * The obvious consequence: clearing site data deletes your bookkeeping. The app
 * nags about backups for exactly this reason.
 */
export class IdbDataStore implements DataStore {
	private db: IDBPDatabase | null = null;

	private async connection(): Promise<IDBPDatabase> {
		if (this.db) return this.db;
		this.db = await openDB(DB_NAME, SCHEMA_VERSION, {
			upgrade(db) {
				for (const name of COLLECTIONS) {
					if (!db.objectStoreNames.contains(name)) {
						db.createObjectStore(name, { keyPath: 'id' });
					}
				}
				if (!db.objectStoreNames.contains(META_STORE)) {
					db.createObjectStore(META_STORE, { keyPath: 'id' });
				}
				if (!db.objectStoreNames.contains(ATTACHMENT_STORE)) {
					db.createObjectStore(ATTACHMENT_STORE, { keyPath: 'id' });
				}
			},
		});
		return this.db;
	}

	private initialising: Promise<void> | null = null;

	/** Overlapping calls share one run, so the legacy import cannot race itself. */
	initialise(): Promise<void> {
		this.initialising ??= this.runInitialise().finally(() => {
			this.initialising = null;
		});
		return this.initialising;
	}

	private async runInitialise(): Promise<void> {
		const db = await this.connection();
		await this.importLegacyDatabase(db);

		const existingSettings = await db.get(META_STORE, 'settings');
		if (!existingSettings) {
			await db.put(META_STORE, defaultSettings());
		}

		// Built-in categories are code, not user data: refresh them so corrected
		// tax rules reach existing books. Custom categories are left alone.
		const existingCategories = (await db.getAll(
			'categories',
		)) as ExpenseCategory[];
		const customIds = new Set(
			existingCategories
				.filter((category) => category.isCustom)
				.map((category) => category.id),
		);
		const tx = db.transaction('categories', 'readwrite');
		await Promise.all(
			BUILT_IN_CATEGORIES.filter(
				(category) => !customIds.has(category.id),
			).map((category) => tx.store.put(category)),
		);
		await tx.done;
	}

	/**
	 * Bring over books entered before the rename. Runs once, adds only records
	 * that are not here yet, and leaves the old database in place as a fallback.
	 */
	private async importLegacyDatabase(db: IDBPDatabase): Promise<void> {
		if (await db.get(META_STORE, LEGACY_MARKER.id)) return;

		let existed = true;
		const legacy = await openDB(LEGACY_DB_NAME, undefined, {
			upgrade(_db, oldVersion) {
				if (oldVersion === 0) existed = false;
			},
		});

		const stores = [...COLLECTIONS, ATTACHMENT_STORE].filter(
			(name) =>
				name !== 'categories' && legacy.objectStoreNames.contains(name),
		);
		const records = await Promise.all(
			stores.map(async (name) => ({
				name,
				rows: (await legacy.getAll(name)) as Array<{ id: string }>,
			})),
		);
		const oldSettings = legacy.objectStoreNames.contains(META_STORE)
			? ((await legacy.get(META_STORE, 'settings')) as
					| Settings
					| undefined)
			: undefined;
		legacy.close();
		if (!existed) await deleteDB(LEGACY_DB_NAME);

		const tx = db.transaction([...stores, META_STORE], 'readwrite');
		for (const { name, rows } of records) {
			const target = tx.objectStore(name);
			const present = new Set(await target.getAllKeys());
			for (const row of rows) {
				if (!present.has(row.id)) await target.put(row);
			}
		}

		const meta = tx.objectStore(META_STORE);
		if (oldSettings) {
			const current = (await meta.get('settings')) as
				| Settings
				| undefined;
			const base = current?.onboardingComplete ? current : oldSettings;
			await meta.put({
				...base,
				invoicing: {
					...base.invoicing,
					nextSequence: Math.max(
						oldSettings.invoicing.nextSequence,
						current?.invoicing.nextSequence ?? 1,
					),
				},
			});
		}
		await meta.put(LEGACY_MARKER);
		await tx.done;
	}

	async getSettings(): Promise<Settings> {
		const db = await this.connection();
		const stored = (await db.get(META_STORE, 'settings')) as
			| Settings
			| undefined;
		return stored ?? defaultSettings();
	}

	async saveSettings(settings: Settings): Promise<void> {
		const db = await this.connection();
		await db.put(META_STORE, {
			...settings,
			id: 'settings',
			updatedAt: nowTimestamp(),
		});
	}

	async list<K extends CollectionName>(
		collection: K,
	): Promise<Array<CollectionMap[K]>> {
		const db = await this.connection();
		return (await db.getAll(collection)) as Array<CollectionMap[K]>;
	}

	async get<K extends CollectionName>(
		collection: K,
		id: string,
	): Promise<CollectionMap[K] | undefined> {
		const db = await this.connection();
		return (await db.get(collection, id)) as CollectionMap[K] | undefined;
	}

	async put<K extends CollectionName>(
		collection: K,
		record: CollectionMap[K],
	): Promise<void> {
		const db = await this.connection();
		await db.put(collection, record);
	}

	async putMany<K extends CollectionName>(
		collection: K,
		records: Array<CollectionMap[K]>,
	): Promise<void> {
		if (records.length === 0) return;
		const db = await this.connection();
		const tx = db.transaction(collection, 'readwrite');
		await Promise.all(records.map((record) => tx.store.put(record)));
		await tx.done;
	}

	async remove(collection: CollectionName, id: string): Promise<void> {
		const db = await this.connection();
		await db.delete(collection, id);
	}

	async putAttachment(attachment: Attachment): Promise<void> {
		const db = await this.connection();
		await db.put(ATTACHMENT_STORE, attachment);
	}

	async getAttachment(id: string): Promise<Attachment | undefined> {
		const db = await this.connection();
		return (await db.get(ATTACHMENT_STORE, id)) as Attachment | undefined;
	}

	async listAttachmentMeta(): Promise<Array<Omit<Attachment, 'blob'>>> {
		const db = await this.connection();
		const all = (await db.getAll(ATTACHMENT_STORE)) as Attachment[];
		return all.map(({ blob: _blob, ...meta }) => meta);
	}

	async removeAttachment(id: string): Promise<void> {
		const db = await this.connection();
		await db.delete(ATTACHMENT_STORE, id);
	}

	async exportAll(): Promise<DatabaseSnapshot> {
		const db = await this.connection();
		const attachments = (await db.getAll(ATTACHMENT_STORE)) as Attachment[];

		const encoded = await Promise.all(
			attachments.map(async ({ blob, ...meta }) => ({
				...meta,
				dataUrl: await blobToDataUrl(blob),
			})),
		);

		return {
			version: SCHEMA_VERSION,
			exportedAt: nowTimestamp(),
			settings: await this.getSettings(),
			contacts: await this.list('contacts'),
			invoices: await this.list('invoices'),
			expenses: await this.list('expenses'),
			assets: await this.list('assets'),
			mileage: await this.list('mileage'),
			hours: await this.list('hours'),
			bankTransactions: await this.list('bankTransactions'),
			filedVatReturns: await this.list('filedVatReturns'),
			categories: await this.list('categories'),
			attachments: encoded,
		};
	}

	async importAll(snapshot: DatabaseSnapshot): Promise<void> {
		await this.wipe();
		const db = await this.connection();

		await db.put(META_STORE, { ...snapshot.settings, id: 'settings' });
		await this.putMany('contacts', snapshot.contacts ?? []);
		await this.putMany('invoices', snapshot.invoices ?? []);
		await this.putMany('expenses', snapshot.expenses ?? []);
		await this.putMany('assets', snapshot.assets ?? []);
		await this.putMany('mileage', snapshot.mileage ?? []);
		await this.putMany('hours', snapshot.hours ?? []);
		await this.putMany('bankTransactions', snapshot.bankTransactions ?? []);
		await this.putMany('filedVatReturns', snapshot.filedVatReturns ?? []);
		await this.putMany(
			'categories',
			snapshot.categories ?? BUILT_IN_CATEGORIES,
		);

		for (const attachment of snapshot.attachments ?? []) {
			const { dataUrl, ...meta } = attachment;
			await this.putAttachment({ ...meta, blob: dataUrlToBlob(dataUrl) });
		}
	}

	async clearAll(): Promise<void> {
		await this.wipe();
		// Not awaited: another open tab can hold the deletion up indefinitely.
		void deleteDB(LEGACY_DB_NAME).catch(() => undefined);
	}

	private async wipe(): Promise<void> {
		const db = await this.connection();
		const stores = [...COLLECTIONS, META_STORE, ATTACHMENT_STORE];
		const tx = db.transaction(stores, 'readwrite');
		await Promise.all(stores.map((store) => tx.objectStore(store).clear()));
		// Without the marker the next start would import the old books again.
		await tx.objectStore(META_STORE).put(LEGACY_MARKER);
		await tx.done;
	}
}

// ---------------------------------------------------------------------------

export function blobToDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () =>
			reject(reader.error ?? new Error('Could not read file'));
		reader.readAsDataURL(blob);
	});
}

export function dataUrlToBlob(dataUrl: string): Blob {
	const [header = '', payload = ''] = dataUrl.split(',');
	const mimeMatch = /data:([^;]+)/.exec(header);
	const mimeType = mimeMatch?.[1] ?? 'application/octet-stream';
	const binary = atob(payload);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return new Blob([bytes], { type: mimeType });
}

/** Strip the `data:...;base64,` prefix — what the Anthropic API wants. */
export function base64Payload(dataUrl: string): string {
	return dataUrl.slice(dataUrl.indexOf(',') + 1);
}
