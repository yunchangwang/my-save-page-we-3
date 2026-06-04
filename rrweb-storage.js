"use strict";

const RRWEB_DB_NAME = "SavePageWE_RRWeb";
const RRWEB_DB_VERSION = 1;
const RRWEB_STORE_SNAPSHOTS = "snapshots";
const RRWEB_STORE_META = "meta";

let rrwebDBPromise = null;

function rrwebRequestToPromise(request)
{
    return new Promise(function(resolve,reject)
    {
        request.onsuccess = function()
        {
            resolve(request.result);
        };

        request.onerror = function()
        {
            reject(request.error || new Error("IndexedDB request failed."));
        };
    });
}

function rrwebTransactionDone(transaction)
{
    return new Promise(function(resolve,reject)
    {
        transaction.oncomplete = function()
        {
            resolve();
        };

        transaction.onabort = function()
        {
            reject(transaction.error || new Error("IndexedDB transaction aborted."));
        };

        transaction.onerror = function()
        {
            reject(transaction.error || new Error("IndexedDB transaction failed."));
        };
    });
}

export async function openRrwebDB()
{
    if (rrwebDBPromise == null)
    {
        rrwebDBPromise = new Promise(function(resolve,reject)
        {
            const request = indexedDB.open(RRWEB_DB_NAME,RRWEB_DB_VERSION);

            request.onupgradeneeded = function()
            {
                const db = request.result;
                let store;

                if (!db.objectStoreNames.contains(RRWEB_STORE_SNAPSHOTS))
                {
                    store = db.createObjectStore(RRWEB_STORE_SNAPSHOTS,{ keyPath: "id" });
                    store.createIndex("windowId","windowId",{ unique: false });
                    store.createIndex("tabId","tabId",{ unique: false });
                    store.createIndex("startTime","startTime",{ unique: false });
                }

                if (!db.objectStoreNames.contains(RRWEB_STORE_META))
                {
                    db.createObjectStore(RRWEB_STORE_META,{ keyPath: "key" });
                }
            };

            request.onsuccess = function()
            {
                resolve(request.result);
            };

            request.onerror = function()
            {
                rrwebDBPromise = null;
                reject(request.error || new Error("Failed to open rrweb IndexedDB."));
            };
        });
    }

    return rrwebDBPromise;
}

export async function saveRrwebEvents(windowId,tabId,url,title,events,startTime,endTime)
{
    const db = await openRrwebDB();
    const transaction = db.transaction([ RRWEB_STORE_SNAPSHOTS ],"readwrite");
    const store = transaction.objectStore(RRWEB_STORE_SNAPSHOTS);
    const snapshotId = "page_" + tabId + "_" + startTime;
    const snapshot = {
        id: snapshotId,
        windowId: windowId,
        tabId: tabId,
        url: url,
        title: title,
        startTime: startTime,
        endTime: endTime || Date.now(),
        events: Array.isArray(events) ? events : [],
        eventCount: Array.isArray(events) ? events.length : 0
    };

    await rrwebRequestToPromise(store.put(snapshot));
    await rrwebTransactionDone(transaction);

    return snapshotId;
}

export async function appendRrwebEvents(snapshotId,newEvents)
{
    const db = await openRrwebDB();
    const transaction = db.transaction([ RRWEB_STORE_SNAPSHOTS ],"readwrite");
    const store = transaction.objectStore(RRWEB_STORE_SNAPSHOTS);
    const snapshot = await rrwebRequestToPromise(store.get(snapshotId));

    if (!snapshot)
    {
        await rrwebTransactionDone(transaction);
        return null;
    }

    const existingKeys = new Set(snapshot.events.map(function(event)
    {
        return event && typeof event.timestamp == "number" ? event.timestamp + ":" + event.type : "";
    }));

    const uniqueEvents = (Array.isArray(newEvents) ? newEvents : []).filter(function(event)
    {
        const key = event && typeof event.timestamp == "number" ? event.timestamp + ":" + event.type : "";
        return key != "" && !existingKeys.has(key);
    });

    if (uniqueEvents.length > 0)
    {
        snapshot.events.push(...uniqueEvents);
        snapshot.eventCount = snapshot.events.length;
        snapshot.endTime = Date.now();
        await rrwebRequestToPromise(store.put(snapshot));
    }

    await rrwebTransactionDone(transaction);

    return snapshot.id;
}

export async function getRrwebSnapshotsByWindow(windowId)
{
    const db = await openRrwebDB();
    const transaction = db.transaction([ RRWEB_STORE_SNAPSHOTS ],"readonly");
    const store = transaction.objectStore(RRWEB_STORE_SNAPSHOTS);
    const index = store.index("windowId");
    const snapshots = await rrwebRequestToPromise(index.getAll(IDBKeyRange.only(windowId)));

    await rrwebTransactionDone(transaction);

    return snapshots.sort(function(a,b) { return a.startTime-b.startTime; });
}

export async function clearRrwebSnapshotsByWindow(windowId)
{
    const db = await openRrwebDB();
    const transaction = db.transaction([ RRWEB_STORE_SNAPSHOTS ],"readwrite");
    const store = transaction.objectStore(RRWEB_STORE_SNAPSHOTS);
    const index = store.index("windowId");
    let deletedCount = 0;

    await new Promise(function(resolve,reject)
    {
        const request = index.openCursor(IDBKeyRange.only(windowId));

        request.onsuccess = function(event)
        {
            const cursor = event.target.result;

            if (cursor == null)
            {
                resolve();
                return;
            }

            cursor.delete();
            deletedCount++;
            cursor.continue();
        };

        request.onerror = function()
        {
            reject(request.error || new Error("Failed to clear rrweb snapshots."));
        };
    });

    await rrwebTransactionDone(transaction);

    return deletedCount;
}
