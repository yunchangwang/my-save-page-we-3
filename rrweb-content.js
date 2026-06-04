"use strict";

(function()
{
    let stopFn = null;
    let events = [];
    let eventBuffer = [];
    let isRecording = false;
    let recordingWindowId = 0;
    let eventSyncTimer = 0;
    let pageStartTime = 0;
    let hasCreatedSnapshot = false;
    let currentSnapshotId = null;
    let isSyncingEvents = false;

    chrome.runtime.onMessage.addListener(function(message,sender,sendResponse)
    {
        switch (message.type)
        {
            case "pingRrwebRecorder":
                sendResponse({ pong: true, isRecording: isRecording, eventCount: events.length });
                break;

            case "startRrwebRecording":
                startRecording(message.windowId);
                sendResponse({ started: isRecording, eventCount: events.length });
                break;

            case "stopRrwebRecording":
                stopRecordingAndSave().then(function()
                {
                    sendResponse({ stopped: true, eventCount: events.length });
                }).catch(function(error)
                {
                    sendResponse({ stopped: false, eventCount: events.length, error: error.message });
                });
                return true;

            case "getRrwebRecordingState":
                sendResponse({ isRecording: isRecording, eventCount: events.length, bufferedCount: eventBuffer.length });
                break;
        }
    });

    function startRecording(windowId)
    {
        if (isRecording) return;

        if (typeof rrweb == "undefined" || typeof rrweb.record != "function")
        {
            console.error("[SavePageWE rrweb] rrweb is not loaded.");
            return;
        }

        recordingWindowId = windowId || 0;
        pageStartTime = Date.now();
        events = [];
        eventBuffer = [];
        hasCreatedSnapshot = false;
        currentSnapshotId = null;
        isSyncingEvents = false;

        stopFn = rrweb.record({
            emit: function(event)
            {
                events.push(event);
                eventBuffer.push(event);

                if (eventBuffer.length >= 50)
                {
                    syncEventsToIndexedDB(false);
                }
            },
            recordCanvas: true,
            recordCrossOriginIframes: true,
            collectFonts: true,
            recordAfter: "load",
            packFn: false,
            sampling: {
                mousemove: 25,
                mouseInteraction: true,
                scroll: 50,
                input: "last"
            },
            maskInputOptions: {
                password: true
            },
            slimDOMOptions: {
                script: false,
                comment: true,
                headFavicon: false,
                headWhitespace: true
            },
            blockClass: "savepage-rrweb-block",
            blockSelector: "[data-savepage-transient], [id^='savepage-']",
            ignoreClass: "savepage-rrweb-ignore"
        });

        isRecording = true;
        eventSyncTimer = window.setInterval(function()
        {
            if (eventBuffer.length > 0)
            {
                syncEventsToIndexedDB(false);
            }
        },500);

        window.addEventListener("beforeunload",handlePageUnload);
        window.addEventListener("pagehide",handlePageUnload);
        document.addEventListener("visibilitychange",handleVisibilityChange);
    }

    function stopRecordingAndSave()
    {
        if (!isRecording)
        {
            return Promise.resolve();
        }

        if (stopFn)
        {
            stopFn();
            stopFn = null;
        }

        if (eventSyncTimer)
        {
            window.clearInterval(eventSyncTimer);
            eventSyncTimer = 0;
        }

        window.removeEventListener("beforeunload",handlePageUnload);
        window.removeEventListener("pagehide",handlePageUnload);
        document.removeEventListener("visibilitychange",handleVisibilityChange);

        return flushEventsToIndexedDB().finally(function()
        {
            isRecording = false;
            recordingWindowId = 0;
            eventBuffer = [];
            pageStartTime = 0;
            hasCreatedSnapshot = false;
            currentSnapshotId = null;
            isSyncingEvents = false;
        });
    }

    function syncEventsToIndexedDB(force)
    {
        if (eventBuffer.length == 0 || isSyncingEvents) return;

        const eventsToSync = eventBuffer.slice();
        eventBuffer = [];
        isSyncingEvents = true;

        chrome.runtime.sendMessage({
            type: "saveRrwebEvents",
            windowId: recordingWindowId,
            url: window.location.href,
            title: document.title,
            events: eventsToSync,
            isAppend: hasCreatedSnapshot,
            snapshotId: currentSnapshotId,
            startTime: pageStartTime
        }).then(function(response)
        {
            if (response && response.success)
            {
                hasCreatedSnapshot = true;
                currentSnapshotId = response.snapshotId || currentSnapshotId;
            }
            else
            {
                eventBuffer = eventsToSync.concat(eventBuffer);
                console.error("[SavePageWE rrweb] Failed to sync events:", response && response.error);
            }
        }).catch(function(error)
        {
            eventBuffer = eventsToSync.concat(eventBuffer);
            console.error("[SavePageWE rrweb] Event sync failed:", error);
        }).finally(function()
        {
            isSyncingEvents = false;
            if (force && eventBuffer.length > 0)
            {
                syncEventsToIndexedDB(force);
            }
        });
    }

    function flushEventsToIndexedDB()
    {
        if (isSyncingEvents)
        {
            return new Promise(function(resolve)
            {
                window.setTimeout(resolve,100);
            }).then(flushEventsToIndexedDB);
        }

        if (eventBuffer.length == 0)
        {
            return Promise.resolve();
        }

        const eventsToSync = eventBuffer.slice();
        eventBuffer = [];
        isSyncingEvents = true;

        return chrome.runtime.sendMessage({
            type: "saveRrwebEvents",
            windowId: recordingWindowId,
            url: window.location.href,
            title: document.title,
            events: eventsToSync,
            isAppend: hasCreatedSnapshot,
            snapshotId: currentSnapshotId,
            startTime: pageStartTime
        }).then(function(response)
        {
            if (response && response.success)
            {
                hasCreatedSnapshot = true;
                currentSnapshotId = response.snapshotId || currentSnapshotId;
            }
            else
            {
                eventBuffer = eventsToSync.concat(eventBuffer);
                throw new Error((response && response.error) || "Failed to flush rrweb events.");
            }
        }).catch(function(error)
        {
            eventBuffer = eventsToSync.concat(eventBuffer);
            throw error;
        }).finally(function()
        {
            isSyncingEvents = false;
        });
    }

    function handlePageUnload()
    {
        syncEventsToIndexedDB(true);
    }

    function handleVisibilityChange()
    {
        if (document.visibilityState == "hidden")
        {
            syncEventsToIndexedDB(true);
        }
    }
})();
