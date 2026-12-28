// steel_fem_worker.js
// H形鋼 Co-rotational MITC4 シェル非線形FEM WebAssembly バックグラウンドワーカー
// 同じディレクトリに Emscripten でビルドした steel_shell_wasm.js / steel_shell_wasm.wasm を配置してください。

let wasmMod = null;

function readMeshBuffers(includeIndices) {
    const vCount = wasmMod._GetRenderVertexCount();
    const posPtr = wasmMod._GetRenderPositionsPtr();
    const nrmPtr = wasmMod._GetRenderNormalsPtr();
    const colPtr = wasmMod._GetRenderColorsPtr();
    const telPtr = wasmMod._GetTelemetryPtr();

    // ALLOW_MEMORY_GROWTH に対応するため毎回最新の HEAP バッファからスライスコピーを作成
    const positions = new Float32Array(wasmMod.HEAPF32.buffer, posPtr, vCount * 3).slice();
    const normals   = new Float32Array(wasmMod.HEAPF32.buffer, nrmPtr, vCount * 3).slice();
    const colors    = new Float32Array(wasmMod.HEAPF32.buffer, colPtr, vCount * 4).slice();
    const telemetry = new Float32Array(wasmMod.HEAPF32.buffer, telPtr, 32).slice();

    const transfer = [positions.buffer, normals.buffer, colors.buffer, telemetry.buffer];
    const result = { vCount, positions, normals, colors, telemetry };

    if (includeIndices) {
        const iCount = wasmMod._GetRenderIndexCount();
        const idxPtr = wasmMod._GetRenderIndicesPtr();
        const indices = new Uint32Array(wasmMod.HEAPU32.buffer, idxPtr, iCount).slice();
        result.iCount = iCount;
        result.indices = indices;
        transfer.push(indices.buffer);
    }

    return { result, transfer };
}

self.onmessage = async (ev) => {
    const msg = ev.data;
    try {
        if (msg.type === 'load') {
            importScripts('./steel_shell_wasm.js');
            if (typeof createSteelFemModule !== 'function') {
                throw new Error('createSteelFemModule が見つかりません。Emscripten ビルドオプション (-s MODULARIZE=1 -s EXPORT_NAME=createSteelFemModule) を確認してください。');
            }
            wasmMod = await createSteelFemModule();
            self.postMessage({ type: 'loaded' });
            return;
        }

        if (!wasmMod) {
            throw new Error('Wasm モジュールが未初期化です。');
        }

        if (msg.type === 'initPreset') {
            const t0 = performance.now();
            const rc = wasmMod._InitSteelPresetWithOptions(
                msg.presetId,
                msg.imperfectionRatio,
                msg.enableLoadStiffeners,
                msg.enableFullLateralBrace
            );
            const computeMs = performance.now() - t0;
            if (rc !== 0) {
                self.postMessage({ type: 'error', message: `初期化に失敗しました (rc=${rc})` });
                return;
            }
            if (typeof msg.deformationScale === 'number') {
                wasmMod._SetDeformationScale(msg.deformationScale);
            }
            if (typeof msg.displayMode === 'number') {
                wasmMod._RefreshDisplayField(msg.displayMode);
            }
            const { result, transfer } = readMeshBuffers(true);
            self.postMessage({ type: 'inited', rc, computeMs, ...result }, transfer);
            return;
        }

        if (msg.type === 'step') {
            const t0 = performance.now();
            const rc = wasmMod._StepLoading(msg.deltaDispMm, msg.displayMode);
            const computeMs = performance.now() - t0;
            const { result, transfer } = readMeshBuffers(false);
            self.postMessage({ type: 'stepDone', rc, computeMs, ...result }, transfer);
            return;
        }

        if (msg.type === 'reset') {
            wasmMod._ResetSimulation();
            if (typeof msg.deformationScale === 'number') {
                wasmMod._SetDeformationScale(msg.deformationScale);
            }
            if (typeof msg.displayMode === 'number') {
                wasmMod._RefreshDisplayField(msg.displayMode);
            }
            const { result, transfer } = readMeshBuffers(false);
            self.postMessage({ type: 'resetDone', ...result }, transfer);
            return;
        }

        if (msg.type === 'refreshDisplay') {
            wasmMod._RefreshDisplayField(msg.displayMode);
            const { result, transfer } = readMeshBuffers(false);
            self.postMessage({ type: 'frameUpdated', ...result }, transfer);
            return;
        }

        if (msg.type === 'setScale') {
            wasmMod._SetDeformationScale(msg.scale);
            const { result, transfer } = readMeshBuffers(false);
            self.postMessage({ type: 'frameUpdated', ...result }, transfer);
            return;
        }

        if (msg.type === 'previewBuckling') {
            const rc = wasmMod._PreviewBucklingMode(msg.modeIdx, msg.ampMm);
            if (rc !== 0) {
                self.postMessage({ type: 'error', message: `座屈モード ${msg.modeIdx + 1} の取得に失敗しました (rc=${rc})` });
                return;
            }
            const { result, transfer } = readMeshBuffers(false);
            self.postMessage({ type: 'bucklingPreview', modeIdx: msg.modeIdx, ...result }, transfer);
            return;
        }
    } catch (err) {
        self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
    }
};
