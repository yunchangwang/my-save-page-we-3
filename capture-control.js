"use strict";

document.addEventListener("DOMContentLoaded",onLoadPage,false);

var targetTabId = 0;
var targetWindowId = 0;
var initialTabId = 0;
var controlTabId = 0;
var statusPollTimer = 0;
var trackingListeners = [];
var previousTabState = {};  // 用于记录之前Tab的监听状态
var isGloballyListening = false;  // 全局监听状态：用户是否开启了监听
var isMigrating = false;  // 是否正在迁移中（防止重复迁移）
var isNetworkRecording = false;  // 网络录制状态
var isVideoRecording = false;  // 视频录制状态
var videoRecorder = null;
var videoStream = null;
var videoSessionId = "";
var videoChunkIndex = 0;
var videoChunkWritePromises = [];
var videoChunkWriteError = null;
var videoRecordedBytes = 0;
var videoMimeType = "";
var videoStartedAt = 0;
var videoTargetTabId = 0;
var videoTargetTitle = "";
var videoAudioContext = null;
var videoSegments = [];
var videoSegmentSequence = 0;
var isVideoSwitching = false;
var pendingVideoTabId = 0;
var videoCaptureDBPromise = null;
var videoCaptureDBName = "SavePageWE_Video";
var videoCaptureDBVersion = 1;
var videoCaptureChunkStore = "chunks";

function onLoadPage()
{
    targetWindowId = getTargetWindowId();
    initialTabId = getInitialTabId();
    targetTabId = initialTabId;  // 初始化时使用初始Tab ID
    registerCaptureControlTab();

    document.getElementById("save-settings-button").addEventListener("click",saveSettings,false);
    document.getElementById("start-button").addEventListener("click",startListening,false);
    document.getElementById("stop-button").addEventListener("click",stopListeningAndSave,false);
    document.getElementById("clear-button").addEventListener("click",clearBufferedSnapshots,false);
    document.getElementById("capture-network-checkbox").addEventListener("change",handleNetworkCheckboxChange,false);
    document.getElementById("capture-video-checkbox").addEventListener("change",handleVideoCheckboxChange,false);
    chrome.runtime.onMessage.addListener(handleCaptureControlMessage);
    window.addEventListener("beforeunload",cleanup,false);

    loadSettings();
    setupTabTracking();
    refreshStatus();
    startStatusPolling();
}

async function startListening()
{
    var tab,state,checkbox,videoCheckbox;

    setStatus("正在开启监听...");

    try
    {
        tab = await getTargetTab();
        await ensureCaptureScript(tab.id);
        state = await sendTabMessage(tab.id,{ type: "startAutoCapture" });

        if (!state) {
            setStatus("开启监听失败。");
        } else {
            isGloballyListening = true;
            console.log("[AutoCapture] 全局监听已开启");

            checkbox = document.getElementById("capture-network-checkbox");
            if (checkbox && checkbox.checked) {
                await startNetworkRecordingInternal(tab);
            }

            videoCheckbox = document.getElementById("capture-video-checkbox");
            if (videoCheckbox && videoCheckbox.checked) {
                await startVideoRecordingInternal(tab,true);
            }

            await refreshStatus();
        }
    }
    catch (e)
    {
        setStatus("无法开启监听。\n" + e.message);
    }
}

async function stopListeningAndSave()
{
    var tab,state,snapshots,i,snapshot,content,htmlSnapshots,harData,networkStatus,checkbox,videoFiles,completedRecordings,har;

    setStatus("正在停止监听...");
    console.log("[DEBUG] ========== stopListeningAndSave 开始执行 ==========");

    try
    {
        isGloballyListening = false;
        console.log("[AutoCapture] 全局监听已停止");

        tab = await getTargetTab();
        await ensureCaptureScript(tab.id);
        state = await sendTabMessage(tab.id,{ type: "stopAutoCapture" });

        if (!state) setStatus("Failed to stop listener.");
        else if (state.pending)
        {
            setStatus("正在等待当前抓取完成...");
            await waitForCaptureIdle(tab.id);
        }

        // 停止网络录制并收集HAR数据
        checkbox = document.getElementById("capture-network-checkbox");
        console.log("[DEBUG] checkbox 元素:", checkbox);
        console.log("[DEBUG] checkbox.checked:", checkbox ? checkbox.checked : "checkbox is null");
        console.log("[DEBUG] isNetworkRecording:", isNetworkRecording);

        harData = null;

        if (checkbox && checkbox.checked) {
            console.log("[DEBUG] 进入了接口抓取分支");

            if (isNetworkRecording) {
                console.log("[DEBUG] 正在停止网络录制...");
                await stopNetworkRecordingInternal();
                console.log("[DEBUG] 网络录制已停止");
            }

            // 获取网络录制状态并收集HAR数据
            try {
                networkStatus = await sendRuntimeMessage({ type: "getNetworkStatus" });

                if (networkStatus && networkStatus.totalEntryCount > 0) {
                    setStatus("正在获取HAR数据...");

                    // 将 HAR 数据存储到 IndexedDB
                    const storeResponse = await sendRuntimeMessage({ type: "storeHarInIndexedDB" });

                    if (storeResponse && !storeResponse.error) {
                        console.log("[Network Monitor] 正在从 IndexedDB 读取 HAR 数据...");

                        // 从 IndexedDB 读取数据
                        harData = await getHarFromIndexedDB();

                        console.log("[Network Monitor] HAR 数据读取成功，长度:", harData.length);
                    }
                }
            } catch (e) {
                console.error("[Network Monitor] 获取HAR数据失败:", e);
            }
        } else {
            console.log("[DEBUG] 未勾选接口抓取复选框，跳过HAR数据收集");
        }

        if (isVideoRecording) {
            try {
                setStatus("正在停止视频录制...");
                await stopVideoRecordingInternal({ discard: false });
            } catch (e) {
                console.error("[Video Recorder] 停止视频录制失败:", e);
            }
        }

        videoFiles = await buildVideoFilesForZip();

        // 收集所有HTML快照（按窗口收集，包含该窗口内所有tab的快照）
        snapshots = await getSnapshotListByWindow(targetWindowId);

        if (snapshots.length == 0 && !harData && videoFiles.length == 0)
        {
            setStatus("监听已停止，但没有可保存的数据。");
            await refreshStatus();
            return;
        }

        htmlSnapshots = [];

        for (i = 0; i < snapshots.length; i++)
        {
            snapshot = snapshots[i];
            content = await sendRuntimeMessage({ type: "getAutoCaptureSnapshotHtml", tabid: snapshot.tabid, id: snapshot.id });

            if (content && content.html)
            {
                setStatus("正在收集第 " + (i+1) + " / " + snapshots.length + " 份快照...");
                htmlSnapshots.push({
                    filename: content.filename,
                    html: content.html
                });
            }
        }

        // 打包下载（包含HAR数据）
        setStatus("正在打包下载...");
        const folder = sanitizeAutoCaptureFolder(document.getElementById("folder-input").value.trim());
        await downloadAsZip(htmlSnapshots, harData, videoFiles, folder);

        // 清理数据（按窗口清理，清理该窗口内所有tab的快照）
        await sendRuntimeMessage({ type: "clearAutoCaptureSnapshotsByWindow", windowid: targetWindowId });
        await sendTabMessage(tab.id,{ type: "resetAutoCaptureStorageState" });

        if (harData) {
            await sendRuntimeMessage({ type: "clearNetworkRecordings" });
            await clearHarFromIndexedDB();  // 清理 IndexedDB 中的 HAR 数据
        }

        if (videoFiles.length > 0) {
            await clearAllVideoChunksFromIndexedDB();
            cleanupVideoRecorder();
            resetVideoSegments();
        }

        var statusMessage = "已打包下载 " + htmlSnapshots.length + " 份快照";
        if (harData) {
            statusMessage += " 和 HAR 文件";
        }
        if (videoFiles.length > 0) {
            statusMessage += " 和 " + videoFiles.length + " 个视频片段";
        }
        statusMessage += "。";
        setStatus(statusMessage);

        window.setTimeout(refreshStatus,500);
    }
    catch (e)
    {
        console.error("停止监听失败:", e);
        setStatus("无法停止监听。\n" + e.message);
    }
}

async function clearBufferedSnapshots()
{
    var tab,state,checkbox;

    setStatus("正在清空缓存快照...");

    try
    {
        isGloballyListening = false;  // 清除全局监听状态
        console.log("[AutoCapture] 全局监听已停止（清空缓存）");

        tab = await getTargetTab();
        await ensureCaptureScript(tab.id);
        state = await sendTabMessage(tab.id,{ type: "stopAutoCapture" });

        if (state && state.pending)
        {
            setStatus("正在等待当前抓取完成...");
            await waitForCaptureIdle(tab.id);
        }

        // 停止网络录制
        checkbox = document.getElementById("capture-network-checkbox");
        if (checkbox && checkbox.checked && isNetworkRecording) {
            await stopNetworkRecordingInternal();

            // 清空网络录制数据
            try {
                await sendRuntimeMessage({ type: "clearNetworkRecordings" });
            } catch (e) {
                console.error("[Network Monitor] 清空网络录制数据失败:", e);
            }
        }

        if (isVideoRecording) {
            await stopVideoRecordingInternal({ discard: true });
        }

        await clearAllVideoChunksFromIndexedDB();
        resetVideoSegments();

        await sendRuntimeMessage({ type: "clearAutoCaptureSnapshotsByWindow", windowid: targetWindowId });
        await sendTabMessage(tab.id,{ type: "resetAutoCaptureStorageState" });

        setStatus("缓存快照已清空。");
        window.setTimeout(refreshStatus,100);
    }
    catch (e)
    {
        setStatus("无法清空缓存快照。\n" + e.message);
    }
}

async function refreshStatus()
{
    var tab,state,storage,lines,folder,limitmb,networkStatus,checkbox,videoElapsed;

    try
    {
        tab = await getTargetTab();
        await ensureCaptureScript(tab.id);
        state = await sendTabMessage(tab.id,{ type: "getAutoCaptureState" });
        storage = await sendRuntimeMessage({ type: "getAutoCaptureStorageState", tabid: tab.id });

        if (!state)
        {
            setStatus("无法读取自动抓取状态。");
            return;
        }

        // 获取网络状态
        checkbox = document.getElementById("capture-network-checkbox");
        if (checkbox && checkbox.checked) {
            try {
                networkStatus = await sendRuntimeMessage({ type: "getNetworkStatus" });
            } catch (e) {
                console.error("[Network Monitor] 获取网络状态失败:", e);
            }
        }

        lines = [];
        lines.push("=== 窗口级监控模式 ===");
        lines.push("窗口ID：" + targetWindowId);
        lines.push("当前Tab：" + tab.title);
        lines.push("当前URL：" + (tab.url && tab.url.length > 60 ? tab.url.substring(0,60) + "..." : tab.url));
        lines.push("");
        lines.push("全局监听：" + (isGloballyListening ? "已开启" : "未开启"));
        lines.push("当前页面监听：" + (state.listening ? "是" : "否"));
        lines.push("抓取进行中：" + (state.capturing ? "是" : "否"));
        lines.push("缓存已满：" + (state.storagefull ? "是" : "否"));
        lines.push("缓存快照数：" + ((storage && storage.snapshotcount) || 0));

        // 显示网络状态
        if (networkStatus) {
            lines.push("网络录制：" + (networkStatus.isRecording ? "进行中" : "未开启"));
            if (networkStatus.totalEntryCount > 0) {
                lines.push("已捕获接口数：" + networkStatus.totalEntryCount);
            }
        }

        if (isVideoRecording) {
            videoElapsed = Math.floor((Date.now()-videoStartedAt)/1000);
            lines.push("视频录制：进行中（" + formatDuration(videoElapsed) + "）");
            lines.push("视频录制Tab：" + (videoTargetTitle || videoTargetTabId));
            lines.push("视频缓存：" + formatBytes(videoRecordedBytes));
            lines.push("视频片段：" + (videoSegments.length+1));
        } else if (videoSegments.length > 0) {
            lines.push("视频录制：已暂停");
            lines.push("视频片段：" + videoSegments.length);
        } else if (document.getElementById("capture-video-checkbox").checked) {
            lines.push("视频录制：未开启");
        }

        folder = document.getElementById("folder-input").value.trim();
        lines.push("保存子目录：" + (folder || "（默认下载目录）"));
        limitmb = +(document.getElementById("limit-input").value || 0);
        lines.push("缓存上限：" + (limitmb > 0 ? limitmb + " MB" : "（未设置）"));
        if (storage) lines.push("已用缓存：" + formatBytes(storage.totalbytes || 0));

        if (storage && storage.filename) lines.push("最近文件：" + storage.filename);
        if (storage && storage.capturedat) lines.push("抓取时间：" + (new Date(storage.capturedat)).toLocaleString());

        setStatus(lines.join("\n"));
    }
    catch (e)
    {
        setStatus("无法读取状态。\n" + e.message);
    }
}

async function loadSettings()
{
    var local;

    local = await chrome.storage.local.get([ "options-autocapturefolder", "options-autocapturelimitmb" ]);

    // 如果存储的值是旧的默认值10，自动更新为新的默认值100
    var limitValue = local["options-autocapturelimitmb"];
    if (limitValue === undefined || limitValue === 10) {
        limitValue = 100;
        // 自动保存新的默认值
        await chrome.storage.local.set({ "options-autocapturelimitmb": 100 });
    }

    document.getElementById("folder-input").value = local["options-autocapturefolder"] || "";
    document.getElementById("limit-input").value = limitValue;
}

async function saveSettings()
{
    var folder,limitmb;
    
    folder = document.getElementById("folder-input").value.trim();
    limitmb = +(document.getElementById("limit-input").value || 10);
    
    if (!(limitmb > 0)) limitmb = 10;
    if (limitmb < 10) limitmb = 10;
    if (limitmb > 2048) limitmb = 2048;
    
    document.getElementById("limit-input").value = limitmb;
    
    await chrome.storage.local.set({ "options-autocapturefolder": folder, "options-autocapturelimitmb": limitmb });
    
    setStatus("自动抓取设置已更新。");
    window.setTimeout(refreshStatus,100);
}

async function getSnapshotList(tabId)
{
    var response;

    response = await sendRuntimeMessage({ type: "getAutoCaptureSnapshotList", tabid: tabId });

    if (!response || !response.snapshots) return [];

    return response.snapshots;
}

async function getSnapshotListByWindow(windowId)
{
    var response;

    response = await sendRuntimeMessage({ type: "getAutoCaptureSnapshotListByWindow", windowid: windowId });

    if (!response || !response.snapshots) return [];

    return response.snapshots;
}

async function waitForCaptureIdle(tabId)
{
    var state,i;
    
    for (i = 0; i < 60; i++)
    {
        await delay(250);
        state = await sendTabMessage(tabId,{ type: "getAutoCaptureState" });
        
        if (state && !state.capturing) return;
    }
    
    throw new Error("等待抓取完成超时。");
}

function applyAutoCaptureFolder(filename)
{
    var folder;
    
    folder = sanitizeAutoCaptureFolder(document.getElementById("folder-input").value.trim());
    
    if (folder == "") return filename;
    
    return folder + "/" + filename;
}

function sanitizeAutoCaptureFolder(folder)
{
    var i,segments,sanitized;
    
    if (!folder) return "";
    
    folder = folder.replace(/\\/g,"/");
    segments = folder.split("/");
    sanitized = [];
    
    for (i = 0; i < segments.length; i++)
    {
        segments[i] = segments[i].trim();
        
        if (segments[i] == "" || segments[i] == "." || segments[i] == "..") continue;
        
        segments[i] = segments[i].replace(/[<>:"|?*\u0000-\u001F]/g,"-");
        
        if (segments[i] != "") sanitized.push(segments[i]);
    }
    
    return sanitized.join("/");
}

async function downloadSnapshot(htmltext,filename)
{
    var blob,objectURL,downloadId;

    blob = new Blob([ htmltext ],{ type: "text/html" });
    objectURL = URL.createObjectURL(blob);

    try
    {
        downloadId = await chrome.downloads.download({ url: objectURL, filename: filename, saveAs: false });
    }
    catch (e)
    {
        URL.revokeObjectURL(objectURL);
        throw e;
    }

    await waitForDownload(downloadId);

    URL.revokeObjectURL(objectURL);
}

async function downloadAsZip(htmlSnapshots, harData, videoFiles, folder)
{
    var zip, filename, i, htmlSnapshot, videoFile, zipBlob, objectURL, downloadId, zipFilename;

    try {
        // 检查 JSZip 是否可用
        if (typeof JSZip === 'undefined') {
            throw new Error('JSZip 库未加载');
        }

        setStatus("正在打包...");

        // 创建 ZIP 对象
        zip = new JSZip();

        // 添加 HTML 文件
        for (i = 0; i < htmlSnapshots.length; i++) {
            htmlSnapshot = htmlSnapshots[i];
            if (htmlSnapshot && htmlSnapshot.html) {
                // 使用原始文件名
                zip.file(htmlSnapshot.filename, htmlSnapshot.html);
                setStatus("正在打包第 " + (i+1) + " / " + htmlSnapshots.length + " 份快照...");
            }
        }

        // 添加 HAR 文件（如果存在）
        if (harData) {
            const harFilename = "network-" + new Date().toISOString().replace(/[:.]/g, "-") + ".har";
            zip.file(harFilename, harData);
            setStatus("已添加HAR文件到ZIP");
        }

        // 添加视频文件（如果存在）
        if (videoFiles && videoFiles.length > 0) {
            for (i = 0; i < videoFiles.length; i++) {
                videoFile = videoFiles[i];
                if (videoFile && videoFile.blob) {
                    zip.file(videoFile.filename, videoFile.blob);
                    setStatus("正在添加第 " + (i+1) + " / " + videoFiles.length + " 个视频文件...");
                }
            }
        }

        // 生成 ZIP 文件
        setStatus("正在生成ZIP文件...");
        zipBlob = await zip.generateAsync({ type: "blob" });

        // 生成文件名
        zipFilename = folder ? (folder + "/capture-" + new Date().toISOString().replace(/[:.]/g, "-") + ".zip") : "capture-" + new Date().toISOString().replace(/[:.]/g, "-") + ".zip";

        // 创建下载
        objectURL = URL.createObjectURL(zipBlob);
        downloadId = await chrome.downloads.download({
            url: objectURL,
            filename: zipFilename,
            saveAs: false
        });

        await waitForDownload(downloadId);
        URL.revokeObjectURL(objectURL);

        return { success: true, downloadId: downloadId };
    } catch (e) {
        console.error("打包下载失败:", e);
        throw e;
    }
}


async function sendRuntimeMessage(message)
{
    var response;

    response = await chrome.runtime.sendMessage(message);

    if (!response) throw new Error("扩展运行时没有返回响应。");

    return response;
}

function formatBytes(bytes)
{
    if (bytes >= 1024*1024) return (bytes/(1024*1024)).toFixed(1) + " MB";
    if (bytes >= 1024) return (bytes/1024).toFixed(1) + " KB";
    return bytes + " B";
}

function formatDuration(totalSeconds)
{
    var minutes,seconds;

    minutes = Math.floor(totalSeconds/60);
    seconds = totalSeconds%60;

    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
}

function waitForDownload(downloadId)
{
    return new Promise(function(resolve,reject)
    {
        chrome.downloads.onChanged.addListener(listener);
        
        function listener(downloadDelta)
        {
            if (downloadDelta.id != downloadId) return;
            
            if (downloadDelta.error && downloadDelta.error.current)
            {
                chrome.downloads.onChanged.removeListener(listener);
                reject(new Error(downloadDelta.error.current));
            }
            else if (downloadDelta.state && downloadDelta.state.current == "interrupted")
            {
                chrome.downloads.onChanged.removeListener(listener);
                reject(new Error("Download interrupted."));
            }
            else if (downloadDelta.state && downloadDelta.state.current == "complete")
            {
                chrome.downloads.onChanged.removeListener(listener);
                resolve();
            }
        }
    });
}

async function ensureCaptureScript(tabId)
{
    var response;
    var styles,i;
    
    response = await trySendTabMessage(tabId,{ type: "getAutoCaptureState" });
    
    if (response) return;
    
    styles = [ "message-panel.css", "lazyload-panel.css", "unsaved-panel.css", "comments-panel.css", "pageinfo-panel.css" ];
    
    for (i = 0; i < styles.length; i++)
    {
        try
        {
            await chrome.scripting.insertCSS({ target: { tabId: tabId }, files: [ styles[i] ], origin: "AUTHOR" });
        }
        catch (e) {}
    }
    
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: [ "content.js" ], world: "ISOLATED" });
    await chrome.scripting.executeScript({ target: { tabId: tabId, allFrames: true }, files: [ "content-frame.js" ], world: "ISOLATED" });
    
    await delay(250);
}

function getTargetTabId()
{
    var params,tabId;

    params = new URLSearchParams(window.location.search);
    tabId = +(params.get("tabId") || 0);

    return tabId;
}

function getTargetWindowId()
{
    var params,windowId;

    params = new URLSearchParams(window.location.search);
    windowId = +(params.get("windowId") || 0);

    return windowId;
}

function getInitialTabId()
{
    var params,tabId;

    params = new URLSearchParams(window.location.search);
    tabId = +(params.get("initialTabId") || 0);

    return tabId;
}

function setupTabTracking()
{
    if (targetWindowId <= 0) return;

    // 监听Tab切换事件
    var tabActivatedListener = function(activeInfo) {
        if (activeInfo.windowId === targetWindowId) {
            handleTabSwitch(activeInfo.tabId);
        }
    };

    // 监听Tab更新事件（页面跳转等）
    var tabUpdatedListener = function(tabId, changeInfo, tab) {
        if (tab.windowId === targetWindowId && tab.active && changeInfo.status === "complete") {
            handleTabUpdate(tab);
        }
    };

    chrome.tabs.onActivated.addListener(tabActivatedListener);
    chrome.tabs.onUpdated.addListener(tabUpdatedListener);

    trackingListeners.push({ event: "onActivated", listener: tabActivatedListener });
    trackingListeners.push({ event: "onUpdated", listener: tabUpdatedListener });

    console.log("[AutoCapture] 窗口级跟踪已启动，窗口ID:", targetWindowId);
}

async function handleTabSwitch(newTabId)
{
    var oldTabId, newTab;

    // 防止重复迁移
    if (isMigrating) {
        console.log("[AutoCapture] 正在迁移中，跳过本次Tab切换");
        return;
    }

    // 获取新Tab信息，检查是否是扩展页面
    try {
        newTab = await chrome.tabs.get(newTabId);
        if (newTab.url && newTab.url.startsWith("chrome-extension://")) {
            console.log("[AutoCapture] 忽略扩展页面的Tab切换:", newTabId);
            return;  // 如果是扩展页面，直接返回，不处理
        }
    } catch (e) {
        console.error("[AutoCapture] 获取Tab信息失败:", e);
        return;
    }

    oldTabId = targetTabId;
    targetTabId = newTabId;

    console.log("[AutoCapture] Tab切换:", oldTabId, "->", newTabId, "全局监听状态:", isGloballyListening);

    // 如果全局监听已开启，自动在新Tab开启监听
    if (isGloballyListening) {
        isMigrating = true;  // 设置迁移标志

        try {
            // 停止旧Tab的监听（如果存在）
            if (oldTabId > 0 && oldTabId !== newTabId) {
                await trySendTabMessage(oldTabId, { type: "stopAutoCapture" });
                console.log("[AutoCapture] 已停止旧Tab的监听:", oldTabId);
            }

            setStatus("检测到Tab切换，正在将监听迁移到新页面...");

            if (document.getElementById("capture-video-checkbox").checked) {
                await prepareVideoRecordingForTab(newTab);
            }

            // 确保脚本已注入
            await ensureCaptureScript(newTabId);

            // 在新Tab开启监听
            await sendTabMessage(newTabId, { type: "startAutoCapture" });
            console.log("[AutoCapture] 监听已迁移到新Tab:", newTabId);

            await refreshStatus();
        } catch (e) {
            console.error("[AutoCapture] 迁移监听失败:", e);
            setStatus("监听迁移失败: " + e.message);
        } finally {
            isMigrating = false;  // 清除迁移标志
        }
    } else {
        console.log("[AutoCapture] 全局监听未开启，不迁移监听状态");
    }
}

async function handleTabUpdate(tab)
{
    // 如果是扩展页面，不处理
    if (tab.url && tab.url.startsWith("chrome-extension://")) {
        return;
    }

    console.log("[AutoCapture] Tab更新:", tab.id, tab.url, "全局监听状态:", isGloballyListening);

    // 重新注入脚本（如果需要）
    await ensureCaptureScript(tab.id);

    // 如果全局监听已开启，在更新后的页面重新开启监听
    if (isGloballyListening && tab.active) {
        try {
            await sendTabMessage(tab.id, { type: "startAutoCapture" });
            console.log("[AutoCapture] 页面更新后已重新开启监听:", tab.id);
            if (document.getElementById("capture-video-checkbox").checked &&
                pendingVideoTabId === tab.id &&
                isVideoCapturableTab(tab)) {
                setStatus("当前Tab需要授权录制：请在页面右键选择“授权录制当前Tab”。");
            }
        } catch (e) {
            console.error("[AutoCapture] 页面更新后重启监听失败:", e);
        }
    }

    // 刷新状态显示
    await refreshStatus();
}

function cleanup()
{
    // 清理事件监听器
    trackingListeners.forEach(function(item) {
        if (item.event === "onActivated") {
            chrome.tabs.onActivated.removeListener(item.listener);
        } else if (item.event === "onUpdated") {
            chrome.tabs.onUpdated.removeListener(item.listener);
        }
    });

    trackingListeners = [];
    stopStatusPolling();
    unregisterCaptureControlTab();
    cleanupVideoRecorder();
}

async function getTargetTab()
{
    var tabs, i;

    if (targetWindowId <= 0) throw new Error("缺少目标窗口。");

    // 获取窗口内所有Tab
    tabs = await chrome.tabs.query({ windowId: targetWindowId });

    if (!tabs || tabs.length === 0) {
        throw new Error("窗口内没有页签。");
    }

    // 过滤掉扩展页面（chrome-extension:// 开头的URL）
    var nonExtensionTabs = tabs.filter(function(tab) {
        return !tab.url || !tab.url.startsWith("chrome-extension://");
    });

    if (nonExtensionTabs.length === 0) {
        throw new Error("窗口内没有可监控的网页。");
    }

    // 优先返回当前targetTabId对应的Tab（如果存在且不是扩展页面）
    if (targetTabId > 0) {
        for (i = 0; i < nonExtensionTabs.length; i++) {
            if (nonExtensionTabs[i].id === targetTabId) {
                return nonExtensionTabs[i];
            }
        }
    }

    // 如果当前targetTabId无效，返回活动Tab（排除扩展页面）
    var activeTabs = nonExtensionTabs.filter(function(tab) {
        return tab.active;
    });

    if (activeTabs.length > 0) {
        targetTabId = activeTabs[0].id;
        return activeTabs[0];
    }

    // 如果没有活动Tab，返回第一个非扩展Tab
    targetTabId = nonExtensionTabs[0].id;
    return nonExtensionTabs[0];
}

async function sendTabMessage(tabId,message)
{
    var response;
    
    response = await trySendTabMessage(tabId,message);
    
    if (!response) throw new Error("内容脚本没有返回响应。");
    
    return response;
}

async function trySendTabMessage(tabId,message)
{
    try
    {
        return await chrome.tabs.sendMessage(tabId,message);
    }
    catch (e)
    {
        return null;
    }
}

function delay(milliseconds)
{
    return new Promise(function(resolve)
    {
        window.setTimeout(resolve,milliseconds);
    });
}

function startStatusPolling()
{
    if (statusPollTimer) return;
    
    statusPollTimer = window.setInterval(refreshStatus,1000);
}

function stopStatusPolling()
{
    if (!statusPollTimer) return;
    
    window.clearInterval(statusPollTimer);
    statusPollTimer = 0;
}

function setStatus(text)
{
    document.getElementById("status").textContent = text;
}

async function registerCaptureControlTab()
{
    var tab;

    try {
        tab = await chrome.tabs.getCurrent();

        if (!tab || tab.id == null) {
            return;
        }

        controlTabId = tab.id;
        await sendRuntimeMessage({ type: "registerCaptureControl", windowid: targetWindowId, controltabid: controlTabId });
    } catch (e) {
        console.error("[AutoCapture] 注册控制台Tab失败:", e);
    }
}

function unregisterCaptureControlTab()
{
    if (!controlTabId) {
        return;
    }

    chrome.runtime.sendMessage({ type: "unregisterCaptureControl", windowid: targetWindowId, controltabid: controlTabId });
}

function handleCaptureControlMessage(message,sender,sendResponse)
{
    if (!message) {
        return;
    }

    if (message.type === "authorizedVideoCaptureStream") {
        retryAuthorizedVideoCapture(message.tabid,message.windowid,message.streamid)
        .then(function(result) {
            if (sendResponse) sendResponse(result || { ok: true });
        })
        .catch(function(error) {
            console.error("[Video Recorder] 授权后重试录制失败:", error);
            if (sendResponse) sendResponse({ ok: false, message: error.message || String(error) });
        });

        return true;
    }

    if (message.type === "authorizedVideoCaptureError") {
        if (!targetWindowId || message.windowid === targetWindowId) {
            setStatus("授权录制当前Tab失败: " + (message.message || "未知错误"));
        }
        return;
    }

    return;
}

/************************************************************************/

/* Network monitoring functions */

async function handleNetworkCheckboxChange()
{
    var checkbox,tab;

    checkbox = document.getElementById("capture-network-checkbox");

    if (isGloballyListening && checkbox.checked && !isNetworkRecording) {
        // 如果已经在监听HTML，且用户勾选了接口抓取，则开始网络录制
        try {
            tab = await getTargetTab();
            await startNetworkRecordingInternal(tab);
        } catch (e) {
            console.error("[Network Monitor] handleNetworkCheckboxChange 开启网络录制失败:", e);
        }
    } else if (!checkbox.checked && isNetworkRecording) {
        // 如果用户取消勾选，则停止网络录制
        stopNetworkRecordingInternal();
    }

    refreshStatus();
}

async function startNetworkRecordingInternal(tab)
{
    var response;

    try {
        if (!tab) {
            setStatus("开启网络录制失败: 缺少目标Tab");
            return;
        }

        // 确保不是扩展页面
        if (tab.url && tab.url.startsWith("chrome-extension://")) {
            setStatus("开启网络录制失败: 不能对扩展页面录制");
            return;
        }

        response = await sendRuntimeMessage({
            type: "startNetworkRecording",
            tabId: tab.id
        });

        if (response && response.error) {
            throw new Error(response.message);
        }

        isNetworkRecording = true;
        console.log("[Network Monitor] 网络录制已开启");
        setStatus("网络录制已开启");
    } catch (e) {
        console.error("[Network Monitor] 开启网络录制失败:", e);
        setStatus("开启网络录制失败: " + e.message);
        isNetworkRecording = false;
    }
}

async function stopNetworkRecordingInternal()
{
    var response;

    try {
        response = await sendRuntimeMessage({ type: "stopNetworkRecording" });

        if (response && response.error) {
            console.error("[Network Monitor] 停止网络录制失败:", response.message);
        } else {
            isNetworkRecording = false;
        }
    } catch (e) {
        console.error("[Network Monitor] 停止网络录制失败:", e);
    }
}

async function exportHarFile()
{
    var response;

    try {
        setStatus("正在导出HAR文件...");
        response = await sendRuntimeMessage({ type: "exportHar" });

        if (response && !response.error) {
            setStatus(response.message);
        } else {
            setStatus("导出HAR失败: " + (response?.message || "未知错误"));
        }
    } catch (e) {
        setStatus("导出HAR失败: " + e.message);
    }
}

/************************************************************************/

/* Video recording functions */

async function handleVideoCheckboxChange()
{
    var checkbox,tab;

    checkbox = document.getElementById("capture-video-checkbox");

    if (isGloballyListening && checkbox.checked && !isVideoRecording) {
        try {
            tab = await getTargetTab();
            await startVideoRecordingInternal(tab,videoSegmentSequence == 0);
        } catch (e) {
            console.error("[Video Recorder] handleVideoCheckboxChange 开启视频录制失败:", e);
        }
    } else if (!checkbox.checked && isVideoRecording) {
        await stopVideoRecordingInternal({ discard: false });
    }

    refreshStatus();
}

function isVideoCapturableTab(tab)
{
    var url;

    url = tab && (tab.url || "");

    return /^(https?:|file:)/i.test(url) && tab.status !== "loading";
}

async function prepareVideoRecordingForTab(tab)
{
    if (!tab) {
        return;
    }

    if (isVideoRecording) {
        await stopVideoRecordingInternal({ discard: false });
    }

    pendingVideoTabId = tab.id;

    if (isVideoCapturableTab(tab)) {
        setStatus("当前Tab需要授权录制：请在页面右键选择“授权录制当前Tab”。");
    } else {
        setStatus("等待页面加载完成后授权视频录制...");
    }

    console.log("[Video Recorder] 等待Tab授权后开始录制", {
        tabId: tab.id,
        url: tab.url,
        pendingUrl: tab.pendingUrl
    });
}

function isVideoAuthorizationError(error)
{
    var message;

    message = error && (error.message || String(error));

    return /Extension has not been invoked|activeTab permission|Chrome pages cannot be captured/i.test(message || "");
}

async function retryAuthorizedVideoCapture(tabId,windowId,streamId)
{
    var tab;

    if (windowId && targetWindowId && windowId !== targetWindowId) {
        return { ok: false, ignored: true };
    }

    if (!document.getElementById("capture-video-checkbox").checked) {
        return { ok: false, ignored: true };
    }

    if (pendingVideoTabId && pendingVideoTabId !== tabId) {
        return { ok: false, ignored: true };
    }

    tab = await chrome.tabs.get(tabId);

    if (!isVideoCapturableTab(tab)) {
        pendingVideoTabId = tab.id;
        setStatus("等待页面加载完成后开始视频录制...");
        return { ok: false, pending: true };
    }

    targetTabId = tab.id;
    await switchVideoRecordingToTab(tab,streamId);
    await refreshStatus();

    return { ok: true };
}

async function switchVideoRecordingToTab(tab,streamId)
{
    if (isVideoSwitching) {
        return;
    }

    if (!tab || (tab.url && tab.url.startsWith("chrome-extension://"))) {
        return;
    }

    if (!isVideoCapturableTab(tab)) {
        pendingVideoTabId = tab.id;
        return;
    }

    if (!streamId && videoSegmentSequence > 0) {
        pendingVideoTabId = tab.id;
        setStatus("当前Tab需要授权录制：请在页面右键选择“授权录制当前Tab”。");
        return;
    }

    if (isVideoRecording && videoTargetTabId === tab.id) {
        return;
    }

    isVideoSwitching = true;

    try {
        if (isVideoRecording) {
            setStatus("正在切换视频录制片段...");
            await stopVideoRecordingInternal({ discard: false });
        }

        await startVideoRecordingInternal(tab,false,streamId);
        pendingVideoTabId = 0;
    } catch (e) {
        console.error("[Video Recorder] 切换视频录制Tab失败:", e);
        if (isVideoAuthorizationError(e)) {
            pendingVideoTabId = tab.id;
            setStatus("当前Tab需要授权录制：请在页面右键选择“授权录制当前Tab”。");
        } else {
            setStatus("切换视频录制失败: " + e.message);
        }
    } finally {
        isVideoSwitching = false;
    }
}

function resetVideoSegments()
{
    videoSegments = [];
    videoSegmentSequence = 0;
    pendingVideoTabId = 0;
}

function createVideoSegmentFilename(sequence,startedAt,tabId)
{
    return "recording-" +
           String(sequence).padStart(3,"0") + "-" +
           new Date(startedAt).toISOString().replace(/[:.]/g,"-") +
           "-tab-" + tabId +
           ".webm";
}

async function buildVideoFilesForZip()
{
    var files,i,segment,chunks,blob;

    files = [];

    for (i = 0; i < videoSegments.length; i++) {
        segment = videoSegments[i];
        chunks = await getVideoChunksFromIndexedDB(segment.sessionId);
        blob = new Blob(chunks.map(function(chunk) { return chunk.blob; }),{ type: segment.mimeType || "video/webm" });

        if (blob.size > 0) {
            files.push({
                filename: segment.filename,
                blob: blob,
                size: blob.size
            });
        }
    }

    return files;
}

async function startVideoRecordingInternal(tab, resetSession, authorizedStreamId)
{
    var streamId,stream,recorderOptions;

    try {
        if (resetSession === undefined) {
            resetSession = true;
        }

        if (!tab) {
            setStatus("开启视频录制失败: 缺少目标Tab");
            return;
        }

        if (tab.url && tab.url.startsWith("chrome-extension://")) {
            setStatus("开启视频录制失败: 不能录制扩展页面");
            return;
        }

        if (!isVideoCapturableTab(tab)) {
            pendingVideoTabId = tab.id;
            setStatus("等待页面加载完成后开始视频录制...");
            return;
        }

        if (!chrome.tabCapture || !chrome.tabCapture.getMediaStreamId) {
            throw new Error("当前浏览器不支持 tabCapture.getMediaStreamId。");
        }

        if (typeof MediaRecorder === "undefined") {
            throw new Error("当前浏览器不支持 MediaRecorder。");
        }

        streamId = authorizedStreamId || await getTabMediaStreamId(tab.id);
        stream = await getTabMediaStream(streamId, true);

        cleanupVideoRecorder();

        if (resetSession) {
            await clearAllVideoChunksFromIndexedDB();
            resetVideoSegments();
        }

        videoStream = stream;
        videoSessionId = "video-" + Date.now() + "-" + tab.id + "-" + (videoSegmentSequence+1);
        videoChunkIndex = 0;
        videoChunkWritePromises = [];
        videoChunkWriteError = null;
        videoRecordedBytes = 0;
        videoMimeType = chooseVideoMimeType();
        videoStartedAt = Date.now();
        videoTargetTabId = tab.id;
        videoTargetTitle = tab.title || "";
        recorderOptions = {
            videoBitsPerSecond: 2500000,
            audioBitsPerSecond: 128000
        };

        if (videoMimeType) {
            recorderOptions.mimeType = videoMimeType;
        }

        keepCapturedAudioAudible(stream);

        videoRecorder = new MediaRecorder(stream, recorderOptions);
        videoRecorder.ondataavailable = function(event) {
            var index,writePromise;

            if (event.data && event.data.size > 0) {
                index = videoChunkIndex++;
                videoRecordedBytes += event.data.size;

                writePromise = storeVideoChunkInIndexedDB(videoSessionId,index,event.data,mimeTypeForChunk(event.data));
                writePromise = writePromise.catch(function(error) {
                    videoChunkWriteError = error;
                    console.error("[Video Recorder] 写入视频分片失败:", error);
                });
                videoChunkWritePromises.push(writePromise);
            }
        };
        videoRecorder.onerror = function(event) {
            console.error("[Video Recorder] MediaRecorder 错误:", event.error || event);
        };
        videoRecorder.start(1000);
        isVideoRecording = true;

        console.log("[Video Recorder] 视频录制已开启", { tabId: tab.id, title: tab.title });
        setStatus("视频录制已开启");
    } catch (e) {
        console.error("[Video Recorder] 开启视频录制失败:", e);
        cleanupVideoRecorder();
        if (isVideoAuthorizationError(e)) {
            pendingVideoTabId = tab.id;
            setStatus("当前Tab需要授权录制：请在页面右键选择“授权录制当前Tab”。");
        } else {
            setStatus("开启视频录制失败: " + e.message);
        }
        isVideoRecording = false;
    }
}

function getTabMediaStreamId(tabId)
{
    return new Promise(function(resolve,reject)
    {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId },
        function(streamId)
        {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }

            if (!streamId) {
                reject(new Error("没有获取到视频流ID。"));
                return;
            }

            resolve(streamId);
        });
    });
}

async function getTabMediaStream(streamId, includeAudio)
{
    var constraints;

    constraints = {
        audio: includeAudio ? {
            mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: streamId
            }
        } : false,
        video: {
            mandatory: {
                chromeMediaSource: "tab",
                chromeMediaSourceId: streamId,
                maxFrameRate: 30
            }
        }
    };

    try {
        return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
        if (includeAudio) {
            console.warn("[Video Recorder] 带音频录制失败，降级为仅视频录制:", e);
            return await getTabMediaStream(streamId, false);
        }

        throw e;
    }
}

function chooseVideoMimeType()
{
    var types,i;

    types = [
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm"
    ];

    for (i = 0; i < types.length; i++) {
        if (MediaRecorder.isTypeSupported(types[i])) {
            return types[i];
        }
    }

    return "";
}

function keepCapturedAudioAudible(stream)
{
    if (!stream || stream.getAudioTracks().length == 0) {
        return;
    }

    try {
        videoAudioContext = new AudioContext();
        videoAudioContext.createMediaStreamSource(stream).connect(videoAudioContext.destination);
    } catch (e) {
        console.warn("[Video Recorder] 无法回放被捕获的Tab音频:", e);
    }
}

function mimeTypeForChunk(blob)
{
    return blob && blob.type ? blob.type : (videoMimeType || "video/webm");
}

async function stopVideoRecordingInternal(options)
{
    options = options || {};

    return new Promise(function(resolve,reject)
    {
        var recorder,mimeType,startedAt,targetTabId,targetTitle,sessionId,recordedBytes,segmentSequence;

        if (!videoRecorder || videoRecorder.state == "inactive") {
            cleanupVideoRecorder();
            resolve(null);
            return;
        }

        recorder = videoRecorder;
        mimeType = videoMimeType || recorder.mimeType || "video/webm";
        startedAt = videoStartedAt || Date.now();
        targetTabId = videoTargetTabId;
        targetTitle = videoTargetTitle;
        sessionId = videoSessionId;
        recordedBytes = videoRecordedBytes;
        segmentSequence = videoSegmentSequence+1;

        recorder.onstop = async function()
        {
            var segment;

            try {
                await delay(0);
                await Promise.all(videoChunkWritePromises);

                if (videoChunkWriteError) {
                    throw videoChunkWriteError;
                }

                recordedBytes = videoRecordedBytes;

                if (options.discard) {
                    await clearVideoSessionFromIndexedDB(sessionId);
                } else if (recordedBytes > 0) {
                    segment = {
                        sessionId: sessionId,
                        sequence: segmentSequence,
                        filename: createVideoSegmentFilename(segmentSequence,startedAt,targetTabId),
                        mimeType: mimeType,
                        startedAt: startedAt,
                        stoppedAt: Date.now(),
                        tabId: targetTabId,
                        title: targetTitle,
                        size: recordedBytes
                    };
                    videoSegments.push(segment);
                    videoSegmentSequence = segmentSequence;
                }

                cleanupVideoRecorder();

                if (!segment) {
                    resolve(null);
                    return;
                }

                console.log("[Video Recorder] 视频录制已停止", {
                    tabId: targetTabId,
                    title: targetTitle,
                    size: recordedBytes
                });

                resolve(segment);
            } catch (e) {
                cleanupVideoRecorder();
                reject(e);
            }
        };

        recorder.onerror = function(event)
        {
            cleanupVideoRecorder();
            reject(event.error || new Error("视频录制失败。"));
        };

        try {
            recorder.requestData();
        } catch (e) {}

        try {
            recorder.stop();
        } catch (e) {
            cleanupVideoRecorder();
            reject(e);
        }
    });
}

function cleanupVideoRecorder()
{
    if (videoRecorder && videoRecorder.state != "inactive") {
        try {
            videoRecorder.stop();
        } catch (e) {}
    }

    if (videoStream) {
        videoStream.getTracks().forEach(function(track) {
            track.stop();
        });
    }

    if (videoAudioContext) {
        try {
            videoAudioContext.close();
        } catch (e) {}
    }

    videoRecorder = null;
    videoStream = null;
    videoSessionId = "";
    videoChunkIndex = 0;
    videoChunkWritePromises = [];
    videoChunkWriteError = null;
    videoRecordedBytes = 0;
    videoMimeType = "";
    videoStartedAt = 0;
    videoTargetTabId = 0;
    videoTargetTitle = "";
    videoAudioContext = null;
    isVideoRecording = false;
}

/************************************************************************/

/* IndexedDB functions for video chunk storage */

async function openVideoCaptureDB()
{
    if (videoCaptureDBPromise == null) {
        videoCaptureDBPromise = new Promise(function(resolve,reject)
        {
            var request;

            request = indexedDB.open(videoCaptureDBName,videoCaptureDBVersion);

            request.onupgradeneeded = function()
            {
                var db,store;

                db = request.result;

                if (!db.objectStoreNames.contains(videoCaptureChunkStore)) {
                    store = db.createObjectStore(videoCaptureChunkStore,{ keyPath: "id", autoIncrement: true });
                    store.createIndex("sessionid","sessionid",{ unique: false });
                }
            };

            request.onsuccess = function()
            {
                resolve(request.result);
            };

            request.onerror = function()
            {
                videoCaptureDBPromise = null;
                reject(request.error || new Error("Failed to open video IndexedDB."));
            };
        });
    }

    return videoCaptureDBPromise;
}

function videoCaptureRequestToPromise(request)
{
    return new Promise(function(resolve,reject)
    {
        request.onsuccess = function()
        {
            resolve(request.result);
        };

        request.onerror = function()
        {
            reject(request.error || new Error("Video IndexedDB request failed."));
        };
    });
}

function videoCaptureTransactionDone(transaction)
{
    return new Promise(function(resolve,reject)
    {
        transaction.oncomplete = function()
        {
            resolve();
        };

        transaction.onabort = function()
        {
            reject(transaction.error || new Error("Video IndexedDB transaction aborted."));
        };

        transaction.onerror = function()
        {
            reject(transaction.error || new Error("Video IndexedDB transaction failed."));
        };
    });
}

async function storeVideoChunkInIndexedDB(sessionId,index,blob,mimeType)
{
    var db,transaction,store;

    db = await openVideoCaptureDB();
    transaction = db.transaction([ videoCaptureChunkStore ],"readwrite");
    store = transaction.objectStore(videoCaptureChunkStore);

    await videoCaptureRequestToPromise(store.add({
        sessionid: sessionId,
        index: index,
        blob: blob,
        size: blob.size || 0,
        mimetype: mimeType || "",
        createdat: Date.now()
    }));

    await videoCaptureTransactionDone(transaction);
}

async function getVideoChunksFromIndexedDB(sessionId)
{
    var db,transaction,store,index,chunks;

    if (!sessionId) {
        return [];
    }

    db = await openVideoCaptureDB();
    transaction = db.transaction([ videoCaptureChunkStore ],"readonly");
    store = transaction.objectStore(videoCaptureChunkStore);
    index = store.index("sessionid");
    chunks = [];

    await new Promise(function(resolve,reject)
    {
        var request;

        request = index.openCursor(IDBKeyRange.only(sessionId));

        request.onsuccess = function(event)
        {
            var cursor,value;

            cursor = event.target.result;

            if (cursor == null) {
                resolve();
                return;
            }

            value = cursor.value;
            chunks.push({
                index: value.index,
                blob: value.blob,
                size: value.size || 0,
                mimetype: value.mimetype || ""
            });

            cursor.continue();
        };

        request.onerror = function()
        {
            reject(request.error || new Error("Failed to read video chunks."));
        };
    });

    await videoCaptureTransactionDone(transaction);

    chunks.sort(function(a,b) { return a.index-b.index; });

    return chunks;
}

async function clearVideoSessionFromIndexedDB(sessionId)
{
    var db,transaction,store,index;

    if (!sessionId) {
        return;
    }

    db = await openVideoCaptureDB();
    transaction = db.transaction([ videoCaptureChunkStore ],"readwrite");
    store = transaction.objectStore(videoCaptureChunkStore);
    index = store.index("sessionid");

    await new Promise(function(resolve,reject)
    {
        var request;

        request = index.openCursor(IDBKeyRange.only(sessionId));

        request.onsuccess = function(event)
        {
            var cursor;

            cursor = event.target.result;

            if (cursor == null) {
                resolve();
                return;
            }

            cursor.delete();
            cursor.continue();
        };

        request.onerror = function()
        {
            reject(request.error || new Error("Failed to clear video chunks."));
        };
    });

    await videoCaptureTransactionDone(transaction);
}

async function clearAllVideoChunksFromIndexedDB()
{
    var db,transaction,store;

    db = await openVideoCaptureDB();
    transaction = db.transaction([ videoCaptureChunkStore ],"readwrite");
    store = transaction.objectStore(videoCaptureChunkStore);

    await videoCaptureRequestToPromise(store.clear());
    await videoCaptureTransactionDone(transaction);
}

/************************************************************************/

/* IndexedDB functions for HAR data transfer */

async function getHarFromIndexedDB()
{
    const dbName = "SavePageWE_HAR";
    const storeName = "harData";

    try {
        // 打开数据库
        const request = indexedDB.open(dbName, 1);
        const db = await new Promise((resolve, reject) => {
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(storeName)) {
                    db.createObjectStore(storeName);
                }
            };
        });

        // 读取数据
        const transaction = db.transaction([storeName], "readonly");
        const store = transaction.objectStore(storeName);
        const getRequest = store.get("currentHar");

        const harString = await new Promise((resolve, reject) => {
            getRequest.onerror = () => reject(getRequest.error);
            getRequest.onsuccess = () => resolve(getRequest.result);
        });

        db.close();

        if (!harString) {
            throw new Error("IndexedDB 中没有 HAR 数据");
        }

        return harString;
    } catch (e) {
        console.error("[IndexedDB] 读取 HAR 数据失败:", e);
        throw e;
    }
}

async function clearHarFromIndexedDB()
{
    const dbName = "SavePageWE_HAR";
    const storeName = "harData";

    try {
        // 打开数据库
        const request = indexedDB.open(dbName, 1);
        const db = await new Promise((resolve, reject) => {
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(storeName)) {
                    db.createObjectStore(storeName);
                }
            };
        });

        // 删除数据
        const transaction = db.transaction([storeName], "readwrite");
        const store = transaction.objectStore(storeName);
        const deleteRequest = store.delete("currentHar");

        await new Promise((resolve, reject) => {
            deleteRequest.onerror = () => reject(deleteRequest.error);
            deleteRequest.onsuccess = () => resolve();
        });

        db.close();

        console.log("[IndexedDB] HAR 数据已清理");
    } catch (e) {
        console.error("[IndexedDB] 清理 HAR 数据失败:", e);
    }
}
