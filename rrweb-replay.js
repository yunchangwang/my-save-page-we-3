"use strict";

document.addEventListener("DOMContentLoaded",function()
{
    initReplay().catch(function(error)
    {
        showError(error.message || String(error));
    });
});

async function initReplay()
{
    const params = new URLSearchParams(window.location.search);
    const windowId = +(params.get("windowId") || 0);
    const meta = document.getElementById("recording-meta");
    const chaptersElement = document.getElementById("chapters");
    const playerTarget = document.getElementById("player");
    const downloadButton = document.getElementById("download-button");

    if (!windowId) {
        throw new Error("缺少windowId参数。");
    }

    const response = await chrome.runtime.sendMessage({ type: "getRrwebSnapshotsByWindow", windowId: windowId });
    const snapshots = response && response.success ? response.snapshots || [] : [];
    const usableSnapshots = snapshots.filter(function(snapshot)
    {
        return Array.isArray(snapshot.events) && snapshot.events.length > 0;
    });

    if (usableSnapshots.length == 0) {
        meta.textContent = "没有可回放的录屏数据。";
        chaptersElement.innerHTML = "<div class=\"empty\">没有可回放的录屏数据。</div>";
        return;
    }

    let events = [];
    let replayChapters = [];
    let eventCount = 0;

    const normalized = buildContinuousTimeline(usableSnapshots);
    events = normalized.events;
    replayChapters = normalized.chapters;

    usableSnapshots.forEach(function(snapshot)
    {
        eventCount += snapshot.events.length;
    });

    const firstTime = events[0] ? events[0].timestamp : 0;
    const lastTime = events[events.length-1] ? events[events.length-1].timestamp : firstTime;
    const durationSeconds = Math.max(0,Math.round((lastTime-firstTime)/1000));

    meta.textContent = usableSnapshots.length + " 个页面，" + eventCount + " 个事件，连续优化回放约 " + formatDuration(durationSeconds);
    chaptersElement.innerHTML = replayChapters.map(function(chapter,index)
    {
        return "<div class=\"chapter\">" +
               "<div class=\"chapter-title\">" + escapeHTML((index+1) + ". " + (chapter.title || chapter.url || "Untitled")) + "</div>" +
               "<div class=\"chapter-url\">" + escapeHTML(chapter.url || "") + "</div>" +
               "<div class=\"chapter-url\">" + chapter.eventCount + " events · " + formatDuration(Math.round(chapter.duration/1000)) + "</div>" +
               "</div>";
    }).join("");

    if (typeof rrwebPlayer == "undefined") {
        throw new Error("rrwebPlayer未加载。");
    }

    new rrwebPlayer({
        target: playerTarget,
        props: {
            events: events,
            autoPlay: true,
            showController: true,
            skipInactive: true,
            mouseTail: {
                duration: 500,
                lineCap: "round",
                lineWidth: 3,
                strokeStyle: "rgba(37, 99, 235, 0.45)"
            }
        }
    });

    downloadButton.addEventListener("click",function()
    {
        const payload = {
            version: 1,
            type: "crossPage",
            exportedAt: Date.now(),
            windowId: windowId,
            pageCount: usableSnapshots.length,
            snapshots: usableSnapshots
        };
        const blob = new Blob([ JSON.stringify(payload,null,2) ],{ type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "rrweb-recording-" + new Date().toISOString().replace(/[:.]/g,"-") + ".json";
        link.click();
        URL.revokeObjectURL(url);
    });
}

function buildContinuousTimeline(snapshots)
{
    const events = [];
    const chapters = [];
    const idleThreshold = 2000;
    const compressedIdle = 800;
    const pageGap = 500;
    let cursor = 0;
    let initialized = false;

    snapshots.forEach(function(snapshot,index)
    {
        const sourceEvents = (snapshot.events || []).slice().sort(function(a,b)
        {
            return a.timestamp-b.timestamp;
        });

        if (sourceEvents.length == 0) return;

        if (initialized) {
            cursor += pageGap;
        } else {
            cursor = sourceEvents[0].timestamp;
            initialized = true;
        }

        const chapterStart = cursor;
        let previousOriginalTime = sourceEvents[0].timestamp;

        sourceEvents.forEach(function(event,eventIndex)
        {
            let delta = eventIndex == 0 ? 0 : Math.max(0,event.timestamp-previousOriginalTime);

            if (delta > idleThreshold) {
                delta = compressedIdle;
            }

            if (eventIndex > 0) {
                cursor += delta;
            }

            const cloned = cloneEvent(event);
            cloned.timestamp = cursor;
            events.push(cloned);
            previousOriginalTime = event.timestamp;
        });

        chapters.push({
            index: index,
            title: snapshot.title,
            url: snapshot.url,
            startTime: chapterStart,
            duration: Math.max(0,cursor-chapterStart),
            eventCount: sourceEvents.length
        });
    });

    return { events: events, chapters: chapters };
}

function cloneEvent(event)
{
    if (typeof structuredClone == "function") {
        return structuredClone(event);
    }

    return JSON.parse(JSON.stringify(event));
}

function showError(message)
{
    document.getElementById("recording-meta").textContent = message;
    document.getElementById("chapters").innerHTML = "<div class=\"empty\">" + escapeHTML(message) + "</div>";
}

function formatDuration(seconds)
{
    const minutes = Math.floor(seconds/60);
    const rest = seconds%60;
    return minutes + ":" + ("0" + rest).slice(-2);
}

function escapeHTML(value)
{
    return String(value).replace(/[&<>"']/g,function(char)
    {
        return {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;"
        }[char];
    });
}
