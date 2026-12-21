// Fields that only exist while the app is running — stream flags, live
// controllers, DOM-derived caches. Stripped from saved/snapshotted copies;
// the live node objects keep them, and restore leaves them absent (falsy).
const RUNTIME_ONLY_FIELDS = ['abortController', 'isStreaming', 'stoppedByUser', 'lastError', 'cachedWidth', 'cachedHeight'];

/**
 * Reads the current DOM layout, node contents, and camera position into a
 * plain state object. Shared by saves and undo snapshots so the two can
 * never drift. Node objects are shallow-copied with runtime-only fields
 * removed — the live array must never be handed to JSON.stringify.
 */
function buildState() {
    nodes.forEach(n => {
        const el = document.getElementById(n.id);
        if (el) {
            const textarea = el.querySelector('.node-input');
            if (textarea) n.htmlText = textarea.innerHTML;
            n.nodeWidth = el.offsetWidth || n.cachedWidth || n.nodeWidth;
            n.nodeHeight = el.offsetHeight || n.cachedHeight || n.nodeHeight;
        }
    });

    return {
        nodes: nodes.map(n => {
            const slim = { ...n };
            for (const k of RUNTIME_ONLY_FIELDS) delete slim[k];
            return slim;
        }),
        groups: groups,
        camera: camera,
        activeNodeId: activeNodeId,
        forkOffsetCounter: forkOffsetCounter
    };
}

// Debounced autosave. Every mutation routes through saveState(), which used
// to POST the full state on every call — dragging, streaming tokens and bulk
// deletes each fired dozens of requests. Mutations now coalesce into one save
// per 800ms quiet window; explicit saves (Ctrl+S) flush immediately.
const SAVE_DEBOUNCE_MS = 800;
let saveDebounceTimer = null;
let saveInFlight = false;
let saveQueuedWhileInFlight = false;
let saveQueuedToast = false;

/**
 * Queues a save. Debounced unless showToastNotification is set (Ctrl+S and
 * other explicit user actions expect the save to happen now).
 */
function saveState(showToastNotification = false) {
    if (showToastNotification) {
        flushSave(true);
        return;
    }
    if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => flushSave(false), SAVE_DEBOUNCE_MS);
}

/**
 * Serializes the DOM and posts it to the backend immediately. Builds state
 * at call time, so the last edit in a burst always wins.
 */
async function flushSave(showToastNotification = false) {
    if (saveDebounceTimer) {
        clearTimeout(saveDebounceTimer);
        saveDebounceTimer = null;
    }
    if (saveInFlight) {
        // A save is already posting; queue one more so edits made during the
        // request still land.
        saveQueuedWhileInFlight = true;
        saveQueuedToast = saveQueuedToast || showToastNotification;
        return;
    }
    saveInFlight = true;
    try {
        const state = buildState();
        // The save commit point is also the undo commit point: what gets
        // persisted is exactly what becomes an undo step.
        if (typeof pushUndoSnapshot === 'function') pushUndoSnapshot(state);
        await apiSaveState(state, showToastNotification);
    } finally {
        saveInFlight = false;
        if (saveQueuedWhileInFlight) {
            saveQueuedWhileInFlight = false;
            const wantToast = saveQueuedToast;
            saveQueuedToast = false;
            flushSave(wantToast);
        }
    }
}

// The browser can kill a pending debounced save when the tab closes or is
// backgrounded — which is exactly when users notice lost edits. sendBeacon
// (with a fetch keepalive fallback) survives unload; the DOM is still
// readable here, so we serialize fresh.
function flushSaveOnUnload() {
    // If a save is merely in flight, its body was built when it started —
    // edits made since then would be lost, so re-send fresh regardless.
    if (!saveDebounceTimer && !saveInFlight) return;
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
    const payload = JSON.stringify({ state: buildState() });
    try {
        if (navigator.sendBeacon) {
            navigator.sendBeacon('/api/save', new Blob([payload], { type: 'application/json' }));
            return;
        }
    } catch (e) { /* fall through to fetch */ }
    try {
        fetch('/api/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true
        });
    } catch (e) { /* nothing else we can do on unload */ }
}
window.addEventListener('beforeunload', flushSaveOnUnload);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSaveOnUnload();
});

/**
 * Clears the canvas and applies canvas-level state (groups, camera, etc).
 * @param {Object} meta - The canvas meta object (groups, camera, ...).
 */
function resetCanvasState(meta) {
    nodes = [];
    groups = meta.groups || {};
    camera = meta.camera || { x: 0, y: 0, zoom: 1 };
    activeNodeId = meta.activeNodeId || null;
    forkOffsetCounter = meta.forkOffsetCounter || 0;

    nodesLayer.querySelectorAll('.node').forEach(el => el.remove());
    let groupsLayer = $('groups-layer');
    if (groupsLayer) groupsLayer.innerHTML = '';
}

/**
 * Creates node objects (and their DOM) from saved node data.
 */
function addRestoredNodes(savedNodes) {
    savedNodes.forEach(savedNode => {
        // Older saves may carry DOM caches that JSON-stringified as `{}` (truthy garbage)
        // — strip them so restored node data never holds fake element references.
        delete savedNode._inputEl;
        // Legacy virtual sandbox nodes are discarded — reference chips are
        // self-contained now, so their payloads no longer resolve from nodes.
        if (!savedNode.isVirtual) {
            createNode(null, null, null, null, null, null, null, savedNode);
        }
    });
}

/**
 * Finalizes a restore: rebuild child id lists from parent links, redraw,
 * reselect. Called once after all nodes exist.
 */
function finalizeRestore() {
    rebuildChildNodeIds();
    if (typeof updateCanvas === 'function') updateCanvas();
    if (activeNodeId) selectNode(activeNodeId);
}

/**
 * Rebuilds the conversation tree, nodes, and groups on the canvas from a
 * state object. Shared by undo/redo and checkpoint restores so they behave
 * identically. (Initial page load uses the streaming loadState() instead so
 * nodes appear progressively.)
 * @param {Object} state - A state object as produced by buildState().
 */
function applyState(state) {
    resetCanvasState(state);
    addRestoredNodes(state.nodes || []);
    finalizeRestore();
}

/**
 * Fetches the saved state from the backend and applies it to the canvas,
 * streaming: the backend sends NDJSON — meta first, then batches of nodes
 * in parents-first order — and each batch is created and painted as it
 * arrives, so a large canvas fills in progressively instead of freezing
 * and then popping in all at once.
 * @returns {boolean} True if state was successfully loaded, false otherwise.
 */
async function loadState() {
    let response;
    try {
        response = await fetch('/api/load');
    } catch (e) {
        console.error("State load failed:", e);
        return false;
    }
    if (!response.ok || !response.body) return false;

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = "";
    let metaApplied = false;
    let gotAny = false;
    let streamComplete = false;
    // Yield to the browser between batches so each one actually paints.
    const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                if (!line.trim()) continue;
                let msg;
                try {
                    msg = JSON.parse(line);
                } catch (e) {
                    console.error("Failed to parse load stream line:", line, e);
                    continue;
                }
                if (msg.status === 'empty') return false;
                if (msg.meta) {
                    resetCanvasState(msg.meta);
                    metaApplied = true;
                } else if (msg.nodes && metaApplied) {
                    addRestoredNodes(msg.nodes);
                    if (typeof updateCanvas === 'function') updateCanvas();
                    gotAny = true;
                    await nextFrame();
                } else if (msg.done) {
                    streamComplete = true;
                }
            }
        }
    } catch (e) {
        // A reload/navigation can abort this fetch mid-stream (the browser
        // logs ERR_INCOMPLETE_CHUNKED_ENCODING against it) — that's benign.
        // Use whatever batches already arrived rather than half-building the
        // canvas and dying.
        console.warn("State load interrupted mid-stream, using partial data:", e);
    }

    if (!metaApplied || !gotAny) return false;
    if (!streamComplete) {
        console.warn("State load stream ended without completion marker — canvas may be incomplete.");
    }
    finalizeRestore();
    return true;
}

/**
 * Deletes all nodes and groups from the saved state database and resets the canvas locally.
 */
async function wipeState() {
    if (await window.customConfirm("Are you sure you want to delete all saved nodes and start fresh?")) {
        await apiSaveState({ nodes: [] });
        location.reload();
    }
}

async function toggleGoTo() {
    const gotoCont = document.querySelector('.chat-goto-container')
    gotoCont.style.display = 'flex'
    gotoCont.addEventListener('mouseup', (e) => {
        e.preventDefault()
        gotoCont.style.display = 'none'
    })
    updateChatHistory('chats-goto',false)
    const gotoDiv = document.getElementById('chats-goto')
    gotoDiv.scrollTop = -gotoDiv.scrollHeight
}

window.addEventListener('contextmenu', (e) => {
    const targetNode = e.target.closest('.node-input')
    if (targetNode) {
        if (targetNode && targetNode.isContentEditable && targetNode.tagName === 'DIV') {
            return;
        }
    }

    if (!e.target.closest('#viewport')) return;

    const nodeEl = e.target.closest('.node');
    if (nodeEl) {
        e.preventDefault();
        targetNodeIdForMenu = nodeEl.id;

        const nodeData = nodes.find(n => n.id === targetNodeIdForMenu);
        const groupItem = document.getElementById('menu-group');
        const ungroupItem = document.getElementById('menu-ungroup');

        let allSameGroup = false;
        if (selectedNodes.size > 1) {
            const groupIds = new Set();
            let anyUngrouped = false;
            selectedNodes.forEach(id => {
                const n = nodes.find(x => x.id === id);
                if (n && n.groupId) {
                    groupIds.add(n.groupId);
                } else {
                    anyUngrouped = true;
                }
            });
            allSameGroup = !anyUngrouped && groupIds.size === 1;
        }

        const sameLineage = (typeof areNodesInSameLineage === 'function') ? areNodesInSameLineage(selectedNodes) : true;

        // Unavailable options are hidden outright rather than shown disabled.
        groupItem.style.display = (selectedNodes.size > 1 && !allSameGroup && sameLineage) ? 'block' : 'none';

        ungroupItem.style.display = (nodeData && nodeData.groupId) ? 'block' : 'none';

        document.getElementById('menu-add-node').style.display = 'none';
        document.getElementById('menu-add-image').style.display = 'none';
        document.getElementById('menu-add-file').style.display = 'none';
        document.getElementById('menu-add-scrape').style.display = 'none';
        document.getElementById('menu-open-palette').style.display = 'none';
        document.getElementById('menu-rename').style.display = 'block';
        document.getElementById('menu-rename-node').style.display = 'block';
        document.getElementById('menu-focus-mode').style.display = 'block';

        const summarizeMenu = document.getElementById('menu-summarize');
        const summarizeSelectedMenu = document.getElementById('menu-summarize-selected');
        const deleteSelectedMenu = document.getElementById('menu-delete-selected');
        const expandSelectedMenu = document.getElementById('menu-expand-selected');
        const collapseSelectedMenu = document.getElementById('menu-collapse-selected');

        if (selectedNodes.size > 1) {
            summarizeSelectedMenu.style.display = 'block';
            deleteSelectedMenu.style.display = 'block';
            expandSelectedMenu.style.display = 'block';
            collapseSelectedMenu.style.display = 'block';

            let anyCollapsed = false;
            let anyExpanded = false;
            selectedNodes.forEach(id => {
                const n = nodes.find(x => x.id === id);
                if (n && n.summaryText && n.summaryText.trim() !== "") {
                    if (n.isCollapsed) anyCollapsed = true;
                    else anyExpanded = true;
                }
            });

            // Unavailable toggles are hidden instead of disabled.
            expandSelectedMenu.style.display = anyCollapsed ? 'block' : 'none';
            collapseSelectedMenu.style.display = anyExpanded ? 'block' : 'none';
        } else {
            summarizeSelectedMenu.style.display = 'none';
            deleteSelectedMenu.style.display = 'none';
            expandSelectedMenu.style.display = 'none';
            collapseSelectedMenu.style.display = 'none';
        }

        const toggleNodeMenu = document.getElementById('menu-toggle-node');
        const deleteNodeMenu = document.getElementById('menu-delete-node');
        if (selectedNodes.size > 1 || !nodeData) {
            toggleNodeMenu.style.display = 'none';
            if (deleteNodeMenu) deleteNodeMenu.style.display = 'none';
        } else {
            if (deleteNodeMenu) deleteNodeMenu.style.display = 'block';
            if (!nodeData.summaryText || nodeData.summaryText.trim() === "") {
                toggleNodeMenu.style.display = 'none';
            } else {
                toggleNodeMenu.style.display = 'block';
                if (nodeData.isCollapsed) {
                    toggleNodeMenu.innerHTML = `<img src="/static/icons/expand.svg" class="file-icon"> Expand Node`;
                } else {
                    toggleNodeMenu.innerHTML = `<img src="/static/icons/collapse.svg" class="file-icon"> Collapse Node`;
                }
            }
        }

        if (nodeData && (nodeData.type === 'document' || nodeData.type === 'image')) {
            summarizeMenu.style.display = 'none';
        } else {
            summarizeMenu.style.display = 'block';
        }

        if (summarizeMenu.style.display === 'block') {
            const hasSummary = nodeData && nodeData.summaryText && nodeData.summaryText.trim() !== "";
            const icon = `<img src="/static/icons/bulb.svg" class="file-icon"></img>`
            summarizeMenu.innerHTML = hasSummary ? icon + ' Re-Summarize Node' : icon + ' Summarize Node';
        }

        contextMenu.style.display = 'block';
        contextMenu.style.left = `${e.clientX}px`;
        contextMenu.style.top = `${e.clientY}px`;
    } else {
        e.preventDefault();
        targetNodeIdForMenu = null;
        document.getElementById('menu-add-node').style.display = 'block';
        document.getElementById('menu-add-image').style.display = 'block';
        document.getElementById('menu-add-file').style.display = 'block';
        document.getElementById('menu-add-scrape').style.display = 'block';
        document.getElementById('menu-open-palette').style.display = 'block';
        document.getElementById('menu-rename').style.display = 'none';
        document.getElementById('menu-rename-node').style.display = 'none';
        document.getElementById('menu-group').style.display = 'none';
        document.getElementById('menu-ungroup').style.display = 'none';
        document.getElementById('menu-summarize').style.display = 'none';
        document.getElementById('menu-summarize-selected').style.display = 'none';
        document.getElementById('menu-delete-selected').style.display = 'none';
        document.getElementById('menu-expand-selected').style.display = 'none';
        document.getElementById('menu-collapse-selected').style.display = 'none';
        document.getElementById('menu-toggle-node').style.display = 'none';
        document.getElementById('menu-focus-mode').style.display = 'none';
        const deleteNodeMenu = document.getElementById('menu-delete-node');
        if (deleteNodeMenu) deleteNodeMenu.style.display = 'none';

        const rect = viewport.getBoundingClientRect();
        contextMenu.dataset.clickX = (e.clientX - rect.left - camera.x) / camera.zoom;
        contextMenu.dataset.clickY = (e.clientY - rect.top - camera.y) / camera.zoom;

        contextMenu.style.display = 'block';
        contextMenu.style.left = `${e.clientX}px`;
        contextMenu.style.top = `${e.clientY}px`;
    }
});

$('menu-open-palette').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    const palette = document.getElementById('sandbox-palette');
    palette.style.display = 'flex';
    palette.style.left = contextMenu.style.left;
    palette.style.top = contextMenu.style.top;
    // Trees refresh on demand now (no background watcher), so opening the
    // palette picks up anything changed while it was closed.
    if (typeof refreshSandboxTrees === 'function') refreshSandboxTrees();
});

$('menu-add-node').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    const x = parseFloat(contextMenu.dataset.clickX || camera.x + 100);
    const y = parseFloat(contextMenu.dataset.clickY || camera.y + 100);
    selectNode(createNode(null, x, y, '', 1, 0, 'Chat_Node', null, 'chat'));
});

$('menu-add-image').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    const x = parseFloat(contextMenu.dataset.clickX || camera.x + 100);
    const y = parseFloat(contextMenu.dataset.clickY || camera.y + 100);
    selectNode(createNode(null, x, y, '', 1, 0, 'Image_Node', null, 'image'));
});

$('menu-add-file').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    const x = parseFloat(contextMenu.dataset.clickX || camera.x + 100);
    const y = parseFloat(contextMenu.dataset.clickY || camera.y + 100);
    selectNode(createNode(null, x, y, '', 1, 0, 'Document_Node', null, 'document'));
});

$('menu-add-scrape').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    const x = parseFloat(contextMenu.dataset.clickX || camera.x + 100);
    const y = parseFloat(contextMenu.dataset.clickY || camera.y + 100);
    selectNode(createNode(null, x, y, '', 1, 0, 'Scrape_Node', null, 'scrape'));
});

$('menu-focus-mode').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    toggleFocusMode(false, targetNodeIdForMenu);
});

window.addEventListener('click', (e) => {
    if (!e.target.closest('#context-menu')) {
        contextMenu.style.display = 'none';
    }
});

// Middle-click must never open <a> links — it fires on mouseup, so a drag that
// passes over a link (e.g. while panning) would otherwise navigate away.
window.addEventListener('mousedown', (e) => {
    if (e.button === 1 && e.target.closest('a')) e.preventDefault();
});
window.addEventListener('auxclick', (e) => {
    if (e.button === 1 && e.target.closest('a')) e.preventDefault();
});

document.addEventListener('paste', (e) => {
    if (e.target.isContentEditable) {
        e.preventDefault();
        const text = (e.originalEvent || e).clipboardData.getData('text/plain');
        document.execCommand('insertText', false, text);
    }
});

window.addEventListener('keydown', (e) => {
    if (e.altKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (typeof wipeState === 'function') wipeState();
    } else if (e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        if (typeof autoLayout === 'function') {
            if (e.ctrlKey || e.metaKey) {
                autoLayout(false);
            } else {
                autoLayout(true);
            }
        }
    } else if (e.altKey && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        if (typeof centerCanvas === 'function') centerCanvas();
    } else if (e.ctrlKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (typeof saveState === 'function') saveState(true);
    } else if (e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (typeof toggleFocusMode === 'function') toggleFocusMode();
    } else if (e.altKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        if (typeof toggleGoTo === 'function') toggleGoTo();
    } 
    // else if(e.shiftKey && e.key === 'Delete') {
    //     const shiftClickEvent = new MouseEvent('click', {
    //         bubbles: true,
    //         cancelable: true,
    //         shiftKey: true
    //     });
    //     document.getElementById(activeNodeId).querySelector('.delete-btn').dispatchEvent(shiftClickEvent)
    //     e.preventDefault()
    //     // centerCanvas()
    // } else if (e.key === 'Delete') {
    //     document.getElementById(activeNodeId).querySelector('.delete-btn').click()
    //     e.preventDefault();
    //     // centerCanvas()
    // }
});

$('menu-summarize').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (targetNodeIdForMenu) {
        const node = nodes.find(n => n.id === targetNodeIdForMenu);
        if (node && !node.isCollapsed) {
            toggleNodeState(targetNodeIdForMenu);
        }
        triggerSingleSummarize(targetNodeIdForMenu);
    }
});


$('menu-summarize-selected').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (selectedNodes.size > 1) {
        selectedNodes.forEach(id => {
            const node = nodes.find(n => n.id === id);
            if (node && !node.isCollapsed) {
                toggleNodeState(id);
            }
            if (typeof triggerSingleSummarize === 'function') triggerSingleSummarize(id);
        });
    }
});

$('menu-delete-selected').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (selectedNodes.size > 1) {
        Array.from(selectedNodes).forEach(id => {
            if (typeof deleteNode === 'function') deleteNode(id, false);
        });
        selectedNodes.clear();
    }
});

$('menu-delete-node').addEventListener('click', (e) => {
    contextMenu.style.display = 'none';
    if (targetNodeIdForMenu) {
        if (typeof deleteNode === 'function') deleteNode(targetNodeIdForMenu, e.shiftKey);
    }
});

$('menu-toggle-node').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (targetNodeIdForMenu && typeof toggleNodeState === 'function') {
        toggleNodeState(targetNodeIdForMenu);
    }
});

$('menu-expand-selected').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (selectedNodes.size > 1) {
        selectedNodes.forEach(id => {
            const node = nodes.find(n => n.id === id);
            if (node && node.isCollapsed) {
                if (typeof toggleNodeState === 'function') toggleNodeState(id);
            }
        });
    }
});

$('menu-collapse-selected').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (selectedNodes.size > 1) {
        selectedNodes.forEach(id => {
            const node = nodes.find(n => n.id === id);
            if (node && !node.isCollapsed) {
                if (typeof toggleNodeState === 'function') toggleNodeState(id);
            }
        });
    }
});

$('menu-rename-node').addEventListener('click', async () => {
    contextMenu.style.display = 'none';
    if (!targetNodeIdForMenu) return;

    const newName = await window.customPrompt(message = 'Enter new base name for this node:', defaultValue = '', title = 'Rename Node');
    if (!newName || newName.trim() === "") return;

    const safeName = newName.trim().replace(/\s+/g, '_');

    const nodeData = nodes.find(n => n.id === targetNodeIdForMenu);
    if (!nodeData) return;

    const oldId = nodeData.id;
    nodeData.name = safeName;
    nodeData.id = undefined; // trigger idfy recalculation without the old id
    const newId = idfy(nodeData);

    nodeData.id = newId;

    // Keep the parent's child id list in sync with the new id.
    const parentNode = nodes.find(n => n.id === nodeData.parentId);
    if (parentNode) {
        const childIds = getChildNodeIds(parentNode);
        const childIndex = childIds.indexOf(oldId);
        if (childIndex !== -1) childIds[childIndex] = newId;
    }

    const el = document.getElementById(oldId);
    if (el) {
        el.id = newId;
        const idLabel = el.querySelector('.node-id');
        if (idLabel) {
            // idLabel.textContent = newId;
            idLabel.setAttribute('data-text', newId.replaceAll('_', ' '));
            idLabel.setAttribute('onclick', `handleIdClick(event, '${newId}')`);
        }
        const toggleBtn = el.querySelector('.toggle-btn');
        if (toggleBtn) {
            toggleBtn.setAttribute('onclick', `event.stopPropagation(); if(typeof toggleNodeState === 'function') toggleNodeState('${newId}')`);
        }
    }

    // Update children's parentId
    nodes.forEach(child => {
        if (child.parentId === oldId) {
            child.parentId = newId;
        }
    });

    if (activeNodeId === oldId) activeNodeId = newId;
    if (selectedNodes.has(oldId)) {
        selectedNodes.delete(oldId);
        selectedNodes.add(newId);
    }

    nodes.forEach(node => {
        let changed = false;
        node.references = node.references.map(ref => {
            if (ref === oldId) {
                changed = true;
                return newId;
            }
            return ref;
        });

        if (changed) {
            const nodeEl = document.getElementById(node.id);
            if (nodeEl) {
                const chips = nodeEl.querySelectorAll('.reference-node');
                chips.forEach(chip => {
                    const oldRef = chip.getAttribute('data-ref');
                    if (oldRef === oldId) {
                        chip.setAttribute('data-ref', newId);
                        chip.setAttribute('data-id', `@${newId}`);
                        const hiddenSpan = chip.querySelector('.ref-text');
                        if (hiddenSpan) {
                            hiddenSpan.textContent = hiddenSpan.textContent.replace(oldId, newId);
                        }
                        const labelSpan = chip.querySelector('.chip-label');
                        if (labelSpan && labelSpan.textContent.includes(oldId)) {
                            labelSpan.textContent = labelSpan.textContent.replace(oldId, newId);
                        }
                    }
                });
            }
        }
    });

    if (typeof drawEdges === 'function') drawEdges();
    if (typeof saveState === 'function') saveState();
});

$('menu-rename').addEventListener('click', async () => {
    contextMenu.style.display = 'none';
    if (!targetNodeIdForMenu) return;

    const newName = await window.customPrompt(message = 'Enter new base name for this branch:', defaultValue = '', title = 'Rename Branch');
    if (!newName || newName.trim() === "") return;

    const safeName = newName.trim().replace(/\s+/g, '_');

    const nodesToUpdate = [targetNodeIdForMenu, ...getDescendants(targetNodeIdForMenu)];
    const idMap = {};

    nodesToUpdate.forEach(oldId => {
        const nodeData = nodes.find(n => n.id === oldId);
        if (!nodeData) return;

        nodeData.name = safeName;

        if (idMap[nodeData.parentId]) {
            nodeData.parentId = idMap[nodeData.parentId];
        }

        nodeData.id = undefined;
        const newId = idfy(nodeData);

        idMap[oldId] = newId;
        nodeData.id = newId;

        // Keep the parent's child id list in sync with the new id.
        const parentNode = nodes.find(n => n.id === nodeData.parentId);
        if (parentNode) {
            const childIds = getChildNodeIds(parentNode);
            const childIndex = childIds.indexOf(oldId);
            if (childIndex !== -1) childIds[childIndex] = newId;
        }

        const el = document.getElementById(oldId);
        if (el) {
            el.id = newId;
            const idLabel = el.querySelector('.node-id');
            if (idLabel) {
                // idLabel.textContent = newId;
                idLabel.setAttribute('data-text', newId.replaceAll('_', ' '));
                idLabel.setAttribute('onclick', `handleIdClick(event, '${newId}')`);
            }
            const toggleBtn = el.querySelector('.toggle-btn');
            if (toggleBtn) {
                toggleBtn.setAttribute('onclick', `event.stopPropagation(); if(typeof toggleNodeState === 'function') toggleNodeState('${newId}')`);
            }
        }
    });

    nodes.forEach(node => {
        let changed = false;

        node.references = node.references.map(ref => {
            if (idMap[ref]) {
                changed = true;
                return idMap[ref];
            }
            return ref;
        });

        if (changed) {
            const nodeEl = document.getElementById(node.id);
            if (nodeEl) {
                const chips = nodeEl.querySelectorAll('.reference-node');
                chips.forEach(chip => {
                    const oldRef = chip.getAttribute('data-ref');
                    if (idMap[oldRef]) {
                        chip.setAttribute('data-ref', idMap[oldRef]);
                        chip.setAttribute('data-id', `@${idMap[oldRef]}`);

                        const hiddenSpan = chip.querySelector('.ref-text');
                        if (hiddenSpan) {
                            hiddenSpan.textContent = hiddenSpan.textContent.replace(oldRef, idMap[oldRef]);
                        }
                    }
                });
            }
        }
    });

    if (typeof drawEdges === 'function') drawEdges();
    if (activeNodeId && idMap[activeNodeId]) {
        selectNode(idMap[activeNodeId]);
    }
});

$('menu-group').addEventListener('click', async () => {
    contextMenu.style.display = 'none';
    if (selectedNodes.size < 2) {
        window.customAlert("Shift-click to select multiple nodes in a lineage first.");
        return;
    }

    const existingGroupIds = new Set();
    selectedNodes.forEach(id => {
        const nodeData = nodes.find(n => n.id === id);
        if (nodeData && nodeData.groupId) {
            existingGroupIds.add(nodeData.groupId);
        }
    });

    if (existingGroupIds.size > 1) {
        window.customAlert("Selected nodes belong to multiple different groups. Please ungroup them first.");
        return;
    }

    let targetGroupId = null;
    if (existingGroupIds.size === 1) {
        targetGroupId = Array.from(existingGroupIds)[0];
    }

    if (targetGroupId) {
        // Add all selected nodes to the existing group
        const group = groups[targetGroupId];
        if (group) {
            selectedNodes.forEach(id => {
                const nodeData = nodes.find(n => n.id === id);
                if (nodeData) {
                    nodeData.groupId = targetGroupId;
                    if (!group.nodes.includes(id)) {
                        group.nodes.push(id);
                    }
                }
            });
        }
    } else {
        const groupResult = await window.customGroupPrompt("Enter a name for this group:", "Group");
        if (!groupResult || !groupResult.name) return;

        const groupName = groupResult.name;
        const groupColor = groupResult.color || '#a0a0a0';

        const groupId = 'group_' + Date.now();
        groups[groupId] = {
            id: groupId,
            name: groupName,
            color: groupColor,
            nodes: Array.from(selectedNodes)
        };

        selectedNodes.forEach(id => {
            const nodeData = nodes.find(n => n.id === id);
            if (nodeData) nodeData.groupId = groupId;
        });
    }

    selectedNodes.clear();
    selectNode(activeNodeId);
    if (typeof saveState === 'function') saveState();
    autoLayout();
});

$('menu-ungroup').addEventListener('click', () => {
    contextMenu.style.display = 'none';
    if (!targetNodeIdForMenu) return;

    const nodeData = nodes.find(n => n.id === targetNodeIdForMenu);
    if (!nodeData || !nodeData.groupId) return;

    const groupId = nodeData.groupId;

    nodes.forEach(n => {
        if (n.groupId === groupId) {
            delete n.groupId;
            const el = document.getElementById(n.id);
            if (el) {
                const colorIndicator = el.querySelector('.node-group-color');
                if (colorIndicator) colorIndicator.style.display = 'none';

                const nodeIdEl = el.querySelector('.node-id');
                if (nodeIdEl) nodeIdEl.style.color = '';

                const nodeIcon = el.querySelector('.node-icon');
                if (nodeIcon) {
                    if (n.type === 'document') nodeIcon.innerHTML = documentIcon() 
                    if (n.type === 'image') nodeIcon.innerHTML = imageIcon() 
                    if (n.type === 'chat') nodeIcon.innerHTML = chatIcon() 
                    if (n.type === 'scrape') nodeIcon.innerHTML = scrapeIcon() 
                }
            }
        }
    });

    delete groups[groupId];
    if (typeof drawGroups === 'function') drawGroups();
    if (typeof saveState === 'function') saveState();
});

window.addEventListener('DOMContentLoaded', async () => {
    if (typeof updateCanvas === 'function') updateCanvas();
    if (typeof fetchSandboxFiles === 'function') fetchSandboxFiles();

    const loaded = await loadState();
    if (!loaded) {
        // Fresh canvas — select the bootstrapped root node.
        selectNode(createNode());
    }

    if (typeof refreshNodeCulling === 'function') refreshNodeCulling();
    setTimeout(() => {
        if (typeof refreshNodeCulling === 'function') refreshNodeCulling();
    }, 60);
});

const handler = (e) => {
    const a = e.target.closest('a');
    if (a && !a.target) a.target = '_blank';
};
document.addEventListener('mouseup', handler);