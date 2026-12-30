// app.js
// H形鋼梁 大変形・座屈非線形シェルFEM Web シミュレータ (Three.js + Web Worker)
// [2026-12-28] 更新: Chaboche+Voce繰返し履歴対応・両側δ軸(δ<0対応)・軸ラベル重なり解消・下縁δ/載荷点δ切替・Pp/Py基準線表示・同一プリセット比較履歴保持
// [2026-12-31] 更新: 計算中・メッシュ生成中のモデル／条件変更ロック機能追加、プリセット3耐力比表記更新(約2.5倍)

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const PRESET_META = [
    {
        id: 0,
        title: '0. 曲げ塑性ヒンジ型',
        subtitle: 'H-300×150×6.5×9 / L=3.0m / 4点曲げ・横補剛有',
        desc: 'コンパクト断面＋4点曲げ純曲げ区間。降伏棚付きChaboche+Voce複合硬化則により、理論耐力(Py・Pp)への整合と繰返し載荷時のバウシンガー効果を再現します。',
        defaultImp: 0.0,
        defaultStiff: 1,
        defaultBrace: 1,
    },
    {
        id: 1,
        title: '1. 横ねじれ座屈 (LTB)',
        subtitle: 'H-300×150×6.5×9 / L=3.6m / 無補剛',
        desc: '中間横補剛なし・上フランジ載荷。横移動と断面ねじれが連成して急激に耐力低下する非弾性横ねじれ座屈を再現します。',
        defaultImp: 1.0 / 1000.0,
        defaultStiff: 1,
        defaultBrace: 0,
    },
    {
        id: 2,
        title: '2. フランジ局部座屈 (FLB)',
        subtitle: 'H-240×240×5×4 / L=2.4m / 4点曲げ',
        desc: '幅厚比 b/tf=30（AIJ・AISC定義 (B/2)/tf）の広幅薄肉フランジ（SM490, F=325MPa）。純曲げ区間の上フランジ先端に明瞭な波打ち局部座屈とポスト座屈挙動が発生します。',
        defaultImp: 1.0 / 400.0,
        defaultStiff: 1,
        defaultBrace: 1,
    },
    {
        id: 3,
        title: '3. ウェブ座屈・スチフナ比較',
        subtitle: 'H-400×150×4×12 / L=2.4m / スチフナ無',
        // [2026-12-31] 更新: 不等間隔メッシュ・全幅線載荷化に伴い耐力差表記を約2.5倍へ更新
        desc: '薄肉ウェブ (hw/tw=94, SS400 F=235MPa)。載荷点スチフナを ON/OFF 切替して、ウェブクリッピング抑止と約2.5倍の耐力差を比較できます。',
        defaultImp: 1.0 / 600.0,
        defaultStiff: 0,
        defaultBrace: 1,
    },
];

// =========================================================================
// 状態管理
// =========================================================================
const state = {
    presetId: 1,
    lastActivePresetId: 1,
    displayMode: 0,          // 0: von Mises, 1: sigma_long, 2: PEEQ, 3: |u_x|
    chartXMode: 'bot',       // 'bot': 下フランジ中央たわみ δ_bot, 'load': 載荷点強制変位 δ_load
    contourEnabled: true,
    ghostEnabled: true,
    rigEnabled: true,
    deformationScale: 1.0,
    currentCameraView: 1,
    bucklingPreviewMode: -1, // -1: 非線形解析結果, 0..2: 座屈モードプレビュー
    bucklingAmpMm: 35.0,
    pendingBucklingRestore: -1,

    // 構造オプション
    imperfectionRatio: 1.0 / 1000.0,
    enableLoadStiffeners: 1,
    enableFullLateralBrace: 0,

    // 実行制御
    wasmReady: false,        // [2026-12-31] 追加: Wasm初期化完了前の操作をブロック
    busy: false,
    autoRunning: false,
    telemetry: new Float32Array(32),
    lastComputeMs: 0,
    curveCurrent: [],  // [{ deflBot, deflLoad, load }]
    curveHistory: [],  // 同一プリセット内比較用ゴースト曲線
};

// =========================================================================
// Three.js シーン初期化
// =========================================================================
const viewport = document.getElementById('viewport');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0f172a);

const camera = new THREE.PerspectiveCamera(40, viewport.clientWidth / viewport.clientHeight, 0.02, 50);
camera.position.set(2.4, 1.35, 3.3);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(viewport.clientWidth, viewport.clientHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
viewport.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.touches = {
    ONE: THREE.TOUCH.ROTATE,
    TWO: THREE.TOUCH.DOLLY_PAN,
};
controls.target.set(0, 0, 1.9);
controls.update();

// ライティング
const hemiLight = new THREE.HemisphereLight(0xe2e8f0, 0x1e293b, 0.9);
scene.add(hemiLight);
const dirLight1 = new THREE.DirectionalLight(0xffffff, 1.35);
dirLight1.position.set(4, 6, 5);
scene.add(dirLight1);
const dirLight2 = new THREE.DirectionalLight(0x93c5fd, 0.55);
dirLight2.position.set(-4, -2, -3);
scene.add(dirLight2);

// 床グリッド
const gridHelper = new THREE.GridHelper(8, 32, 0x334155, 0x1e293b);
gridHelper.position.set(0, -0.35, 1.8);
scene.add(gridHelper);

// 梁メッシュ・ゴーストメッシュ・実験治具グループ
let beamGeometry = null;
let beamMesh = null;
let ghostLine = null;
const rigGroup = new THREE.Group();
scene.add(rigGroup);

const beamMaterialContour = new THREE.MeshStandardMaterial({
    vertexColors: true,
    metalness: 0.25,
    roughness: 0.45,
    side: THREE.FrontSide,
});
const beamMaterialSteel = new THREE.MeshStandardMaterial({
    color: 0x8b9bb0,
    metalness: 0.68,
    roughness: 0.34,
    side: THREE.FrontSide,
});

// ジャッキ可動部参照 (載荷板・ローラー／球座・スライド機構)
let jackAssemblies = [];
let jackBaseTopY = 0.15;

// =========================================================================
// カラーマップ (Turbo 近似 / 符号付き圧縮引張 / 座屈モード)
// =========================================================================
function evalTurboColor(t, outArr, offset) {
    const x = Math.max(0, Math.min(1, t));
    let r, g, b;
    if (x < 0.25) {
        const u = x / 0.25;
        r = 0.08; g = 0.22 + 0.63 * u; b = 0.72 + 0.25 * u;
    } else if (x < 0.5) {
        const u = (x - 0.25) / 0.25;
        r = 0.08 + 0.14 * u; g = 0.85 - 0.03 * u; b = 0.97 - 0.72 * u;
    } else if (x < 0.75) {
        const u = (x - 0.5) / 0.25;
        r = 0.22 + 0.75 * u; g = 0.82 + 0.10 * u; b = 0.25 - 0.17 * u;
    } else {
        const u = (x - 0.75) / 0.25;
        r = 0.97 - 0.12 * u; g = 0.92 - 0.77 * u; b = 0.08 + 0.04 * u;
    }
    outArr[offset + 0] = r;
    outArr[offset + 1] = g;
    outArr[offset + 2] = b;
}

function evalDivergingColor(t, outArr, offset) {
    const x = Math.max(0, Math.min(1, t));
    if (x < 0.5) {
        const u = x / 0.5;
        outArr[offset + 0] = 0.12 + 0.78 * u;
        outArr[offset + 1] = 0.35 + 0.55 * u;
        outArr[offset + 2] = 0.95 - 0.03 * u;
    } else {
        const u = (x - 0.5) / 0.5;
        outArr[offset + 0] = 0.90 + 0.08 * u;
        outArr[offset + 1] = 0.90 - 0.72 * u;
        outArr[offset + 2] = 0.92 - 0.78 * u;
    }
}

function buildVertexRgbFromPacked(packedRgba, vCount, isBucklingMode) {
    const rgb = new Float32Array(vCount * 3);
    const useDiverging = !isBucklingMode && state.displayMode === 1;
    for (let i = 0; i < vCount; ++i) {
        const val = packedRgba[i * 4 + 0];
        if (useDiverging) {
            evalDivergingColor(val, rgb, i * 3);
        } else {
            evalTurboColor(val, rgb, i * 3);
        }
    }
    return rgb;
}

// =========================================================================
// 実験治具 (支点・載荷板＋ローラー／球座追従ジャッキ・横補剛ガイド) の動的構築
// =========================================================================
function disposeObjectTree(obj) {
    const geoms = new Set();
    const mats = new Set();
    obj.traverse((node) => {
        if (node.geometry) geoms.add(node.geometry);
        if (node.material) {
            if (Array.isArray(node.material)) node.material.forEach((m) => mats.add(m));
            else mats.add(node.material);
        }
    });
    geoms.forEach((g) => g.dispose());
    mats.forEach((m) => m.dispose());
}

function rebuildLabRig(tel) {
    while (rigGroup.children.length > 0) {
        const ch = rigGroup.children[0];
        rigGroup.remove(ch);
        disposeObjectTree(ch);
    }
    jackAssemblies = [];

    const L = tel[16] || 3.0;
    const oh = tel[17] || 0.1;
    const H = tel[18] || 0.3;
    const B = tel[19] || 0.15;
    const isTwoPt = tel[20] > 0.5;
    const hasBrace = tel[27] > 0.5;

    const zSupL = oh;
    const zSupR = oh + L;
    const zMid = oh + 0.5 * L;
    const yBot = -0.5 * H;
    const yTop =  0.5 * H;
    jackBaseTopY = yTop;

    gridHelper.position.set(0, yBot - 0.212, zMid);

    // 共通マテリアル
    const supMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.62, roughness: 0.38 });
    const plateMat = new THREE.MeshStandardMaterial({ color: 0x64748b, metalness: 0.72, roughness: 0.30 });
    const rollerMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, metalness: 0.76, roughness: 0.24 });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.52, roughness: 0.48 });
    const pistonMat = new THREE.MeshStandardMaterial({ color: 0xea580c, metalness: 0.60, roughness: 0.30 });
    const ptfeMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, metalness: 0.20, roughness: 0.25 });

    // 1. 両支点（支承板 ＋ 円柱ローラー ＋ 鋼製台座）
    const supPlateH = 0.012;
    const supRollerR = 0.022;
    for (const zPos of [zSupL, zSupR]) {
        const supPlate = new THREE.Mesh(new THREE.BoxGeometry(B * 1.12, supPlateH, 0.072), plateMat);
        supPlate.position.set(0, yBot - 0.5 * supPlateH, zPos);
        rigGroup.add(supPlate);

        const roller = new THREE.Mesh(new THREE.CylinderGeometry(supRollerR, supRollerR, B * 1.18, 24), rollerMat);
        roller.rotation.z = Math.PI / 2;
        roller.position.set(0, yBot - supPlateH - supRollerR, zPos);
        rigGroup.add(roller);

        const baseH = 0.155;
        const base = new THREE.Mesh(new THREE.BoxGeometry(B * 1.30, baseH, 0.12), supMat);
        base.position.set(0, yBot - supPlateH - 2.0 * supRollerR - 0.5 * baseH, zPos);
        rigGroup.add(base);
    }

    // 2. 載荷ジャッキ機構 (1点または2点)
    const loadZs = isTwoPt ? [oh + L / 3.0, oh + (2.0 * L) / 3.0] : [zMid];
    const latFactor = isTwoPt ? 0.866 : 1.0;

    for (const lz of loadZs) {
        if (hasBrace) {
            // 横補剛ON: 載荷板(当て板) ＋ 円柱ローラー(面内回転解放) ＋ 受け座 ＋ ピストン
            const mover = new THREE.Group();
            mover.position.set(0, yTop, lz);

            const plateH = 0.018;
            const rollerR = 0.020;
            const saddleH = 0.024;
            const pistonH = 0.28;

            // 載荷板の材軸幅 74 mm は3D視覚表現用（FEMソルバー上は単一断面への線載荷 lb=0 として評価）
            const plate = new THREE.Mesh(new THREE.BoxGeometry(B * 1.06, plateH, 0.074), plateMat);
            plate.position.set(0, 0.5 * plateH, 0);
            mover.add(plate);

            const roller = new THREE.Mesh(new THREE.CylinderGeometry(rollerR, rollerR, B * 1.12, 24), rollerMat);
            roller.rotation.z = Math.PI / 2;
            roller.position.set(0, plateH + rollerR, 0);
            mover.add(roller);

            const saddle = new THREE.Mesh(new THREE.BoxGeometry(B * 1.12, saddleH, 0.078), supMat);
            saddle.position.set(0, plateH + 2.0 * rollerR + 0.5 * saddleH, 0);
            mover.add(saddle);

            const piston = new THREE.Mesh(new THREE.CylinderGeometry(0.030, 0.030, pistonH, 24), pistonMat);
            piston.position.set(0, plateH + 2.0 * rollerR + saddleH + 0.5 * pistonH, 0);
            mover.add(piston);

            rigGroup.add(mover);
            jackAssemblies.push({ mode: 'roller', mover, lz });
        } else {
            // 横補剛OFF (LTB等): 追従小型載荷板 ＋ 球座(ねじれ解放) ＋ 低摩擦横スライド機構(横移動解放) ＋ ピストン
            const plateH = 0.016;
            const ballR = 0.020;
            const dBall = plateH + 0.018; // フランジ上面から球座中心までの距離
            const carriageTopOffset = 0.036; // 球座中心からスライド接触面まで

            // (A) フランジ追従部（横移動・鉛直変位・断面ねじれに追従しめり込みを防止）
            const followerGroup = new THREE.Group();
            followerGroup.position.set(0, yTop, lz);

            const smallPlate = new THREE.Mesh(new THREE.BoxGeometry(B * 0.72, plateH, 0.070), plateMat);
            smallPlate.position.set(0, 0.5 * plateH, 0);
            followerGroup.add(smallPlate);

            const lowerCup = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.028, 0.010, 20), supMat);
            lowerCup.position.set(0, plateH + 0.004, 0);
            followerGroup.add(lowerCup);
            rigGroup.add(followerGroup);

            // (B) 球座 ＋ 上部ソケット ＋ PTFE低摩擦スライドパッド（水平保持のまま横移動追従）
            const ballCarriageGroup = new THREE.Group();
            ballCarriageGroup.position.set(0, yTop + dBall, lz);

            const ball = new THREE.Mesh(new THREE.SphereGeometry(ballR, 24, 16), rollerMat);
            ballCarriageGroup.add(ball);

            const upperSocket = new THREE.Mesh(new THREE.BoxGeometry(0.068, 0.018, 0.072), supMat);
            upperSocket.position.set(0, 0.021, 0);
            ballCarriageGroup.add(upperSocket);

            const ptfePad = new THREE.Mesh(new THREE.BoxGeometry(0.076, 0.006, 0.076), ptfeMat);
            ptfePad.position.set(0, 0.033, 0);
            ballCarriageGroup.add(ptfePad);
            rigGroup.add(ballCarriageGroup);

            // (C) 横スライドガイドレール ＋ ピストン（X=0固定で鉛直昇降のみ）
            const slideHeadGroup = new THREE.Group();
            slideHeadGroup.position.set(0, yTop + dBall + carriageTopOffset, lz);

            const baseRailW = Math.max(0.36, B * 2.4);
            const railH = 0.022;
            const railMesh = new THREE.Mesh(new THREE.BoxGeometry(baseRailW, railH, 0.078), plateMat);
            railMesh.position.set(0, 0.5 * railH, 0);
            slideHeadGroup.add(railMesh);

            const pistonH = 0.28;
            const piston = new THREE.Mesh(new THREE.CylinderGeometry(0.030, 0.030, pistonH, 24), pistonMat);
            piston.position.set(0, railH + 0.5 * pistonH, 0);
            slideHeadGroup.add(piston);
            rigGroup.add(slideHeadGroup);

            jackAssemblies.push({
                mode: 'spherical',
                followerGroup,
                ballCarriageGroup,
                slideHeadGroup,
                railMesh,
                baseRailW,
                dBall,
                carriageTopOffset,
                latFactor,
                lz,
            });
        }

        // 固定油圧シリンダー
        const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.050, 0.050, 0.24, 24), frameMat);
        cyl.position.set(0, yTop + 0.32, lz);
        rigGroup.add(cyl);
    }

    // 3. 上部反力桁
    const headerLen = isTwoPt ? (L / 3.0 + 0.45) : 0.45;
    const header = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.11, headerLen), frameMat);
    header.position.set(0, yTop + 0.495, zMid);
    rigGroup.add(header);

    // 4. 横補剛ガイドレール（上フランジ両側面に配置し、載荷板・ローラーとの干渉を回避）
    if (hasBrace) {
        const braceMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.45 });
        const sideOffset = 0.5 * B + 0.015;
        for (const sgn of [-1, 1]) {
            const bar = new THREE.Mesh(new THREE.BoxGeometry(0.010, 0.014, L), braceMat);
            bar.position.set(sgn * sideOffset, yTop - 0.005, zMid);
            rigGroup.add(bar);
        }
    }

    rigGroup.visible = state.rigEnabled;
    updateJackPosition(0, 0, 0);
}

function updateJackPosition(targetDispMm, lateralMm = 0, twistDeg = 0) {
    const scale = state.deformationScale;
    const shiftY = -(targetDispMm * 1e-3) * scale;

    for (const asm of jackAssemblies) {
        if (asm.mode === 'roller') {
            asm.mover.position.y = jackBaseTopY + shiftY;
        } else {
            const shiftX = (lateralMm * 1e-3) * scale * asm.latFactor;
            const twRaw = (twistDeg * Math.PI / 180.0) * asm.latFactor;
            const tw = Math.max(-1.3, Math.min(1.3, Math.atan2(scale * Math.sin(twRaw), Math.cos(twRaw))));

            // 載荷板は上フランジ中央へ追従し断面ねじれ角に一致
            asm.followerGroup.position.set(shiftX, jackBaseTopY + shiftY, asm.lz);
            asm.followerGroup.rotation.z = -tw;

            // 球座中心を傾いた載荷板法線上に配置
            const ballX = shiftX + asm.dBall * Math.sin(tw);
            const ballY = jackBaseTopY + shiftY + asm.dBall * Math.cos(tw);
            asm.ballCarriageGroup.position.set(ballX, ballY, asm.lz);

            // 上部スライドレール＆ピストンはX=0を保ったまま鉛直追従（大横移動時はレール幅を自動伸長）
            asm.slideHeadGroup.position.y = ballY + asm.carriageTopOffset;
            const neededHalfW = Math.abs(ballX) + 0.06;
            const railScaleX = Math.max(1.0, (2.0 * neededHalfW) / asm.baseRailW);
            asm.railMesh.scale.x = railScaleX;
        }
    }
}

// =========================================================================
// カメラプリセット
// =========================================================================
function setCameraPreset(viewId) {
    state.currentCameraView = viewId;
    const L = state.telemetry[16] || 3.0;
    const oh = state.telemetry[17] || 0.1;
    const zMid = oh + 0.5 * L;
    controls.target.set(0, 0, zMid);

    // スマホ縦画面など狭いアスペクト比のときのみカメラ距離を自動補正し、PC版(aspect>=1.25)は従来と完全同一
    const vw = Math.max(1, viewport.clientWidth);
    const vh = Math.max(1, viewport.clientHeight);
    const aspect = vw / vh;
    const distFactor = aspect < 1.25 ? Math.min(1.85, 1.35 / Math.max(aspect, 0.65)) : 1.0;

    if (viewId === 1) {
        camera.position.set(L * 0.65 * distFactor, L * 0.36 * distFactor, zMid + L * 0.55 * distFactor);
    } else if (viewId === 2) {
        camera.position.set(L * 0.95 * distFactor, 0.05, zMid);
    } else if (viewId === 3) {
        camera.position.set(0.01, L * 0.95 * distFactor, zMid);
    } else if (viewId === 4) {
        camera.position.set(0.12, 0.08, zMid + L * 0.85 * distFactor);
    }
    controls.update();
}

// =========================================================================
// 理論曲げ耐力 (全塑性耐力 Pp・初回降伏荷重 Py) 算出
// =========================================================================
function computeSectionReferenceLoads(tel) {
    const L = tel[16] || 0;
    const H = tel[18] || 0;
    const B = tel[19] || 0;
    const isTwoPt = tel[20] > 0.5;
    const fyPa = (tel[23] || 0) * 1e6;
    const tf = tel[24] || 0;
    const tw = tel[25] || 0;
    if (L <= 1e-6 || H <= 1e-6 || B <= 1e-6 || fyPa <= 1e-3) {
        return { Py: 0, Pp: 0 };
    }
    const hw = Math.max(0, H - 2.0 * tf);
    const Ix = (B * H * H * H - (B - tw) * hw * hw * hw) / 12.0;
    const Sx = Ix / (0.5 * H);
    const Zp = B * tf * (H - tf) + 0.25 * tw * hw * hw;
    const kM = isTwoPt ? 6.0 : 4.0; // 3点曲げ: M=PL/4 -> P=4M/L, 4点曲げ(L/3): M=(P/2)(L/3)=PL/6 -> P=6M/L
    return {
        Py: (kM * Sx * fyPa / L) * 1e-3,
        Pp: (kM * Zp * fyPa / L) * 1e-3,
    };
}

// =========================================================================
// メッシュ反映 & P-delta グラフ描画
// =========================================================================
function applyMeshData(data, isInit, isBucklingPreview) {
    const rgb = buildVertexRgbFromPacked(data.colors, data.vCount, isBucklingPreview);

    if (isInit || !beamGeometry) {
        if (beamMesh) {
            scene.remove(beamMesh);
            beamGeometry.dispose();
        }
        if (ghostLine) {
            scene.remove(ghostLine);
            ghostLine.geometry.dispose();
            ghostLine.material.dispose();
            ghostLine = null;
        }

        beamGeometry = new THREE.BufferGeometry();
        beamGeometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        beamGeometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
        beamGeometry.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
        beamGeometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
        beamGeometry.computeBoundingSphere();

        beamMesh = new THREE.Mesh(
            beamGeometry,
            (state.contourEnabled || isBucklingPreview) ? beamMaterialContour : beamMaterialSteel
        );
        scene.add(beamMesh);

        const ghostGeom = new THREE.EdgesGeometry(beamGeometry, 25);
        const ghostMat = new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.28 });
        ghostLine = new THREE.LineSegments(ghostGeom, ghostMat);
        ghostLine.visible = state.ghostEnabled;
        scene.add(ghostLine);
    } else {
        beamGeometry.attributes.position.array.set(data.positions);
        beamGeometry.attributes.position.needsUpdate = true;
        beamGeometry.attributes.normal.array.set(data.normals);
        beamGeometry.attributes.normal.needsUpdate = true;
        beamGeometry.attributes.color.array.set(rgb);
        beamGeometry.attributes.color.needsUpdate = true;
        beamMesh.material = (state.contourEnabled || isBucklingPreview) ? beamMaterialContour : beamMaterialSteel;
    }

    if (data.telemetry) {
        state.telemetry.set(data.telemetry);
        if (isBucklingPreview) {
            updateJackPosition(0.0, 0.0, 0.0);
        } else {
            updateJackPosition(state.telemetry[2], state.telemetry[4], state.telemetry[5]);
        }
    }
}

function getPointX(pt) {
    return state.chartXMode === 'load' ? pt.deflLoad : pt.deflBot;
}

function drawLoadDeflectionChart() {
    const canvas = document.getElementById('pdCanvas');
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 背景
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, w, h);

    // 軸ラベルと目盛が絶対に重ならない十分な余白を確保
    const pad = { left: 48, right: 16, top: 20, bottom: 32 };
    const pw = Math.max(10, w - pad.left - pad.right);
    const ph = Math.max(10, h - pad.top - pad.bottom);

    const allPts = [...state.curveHistory, ...state.curveCurrent];
    const pcr1 = state.telemetry[8] || 0;
    const { Py, Pp } = computeSectionReferenceLoads(state.telemetry);
    const maxDispCfg = state.telemetry[22] || 30;

    let minX = 0;
    let maxX = Math.max(8, maxDispCfg * 0.45);
    let minY = 0;
    let maxY = Math.max(50, Pp > 0 ? Pp * 1.25 : 120);
    if (pcr1 > 0 && pcr1 < Math.max(Pp * 2.2, 420)) {
        maxY = Math.max(maxY, pcr1 * 1.15);
    }

    for (const pt of allPts) {
        const xv = getPointX(pt);
        minX = Math.min(minX, xv);
        maxX = Math.max(maxX, xv);
        minY = Math.min(minY, pt.load);
        maxY = Math.max(maxY, pt.load);
    }

    // 範囲パディングと綺麗な丸め（負側たわみ・負側荷重のクリップを完全防止）
    if (minX < -0.5) {
        const spanX = Math.max(10, maxX - minX);
        minX = Math.floor((minX - 0.08 * spanX) / 5) * 5;
        maxX = Math.ceil((maxX + 0.08 * spanX) / 5) * 5;
    } else {
        minX = 0;
        maxX = Math.ceil((maxX * 1.12) / 5) * 5;
    }

    if (minY < -5) {
        const spanY = Math.max(60, maxY - minY);
        minY = Math.floor((minY - 0.08 * spanY) / 20) * 20;
        maxY = Math.ceil((maxY + 0.08 * spanY) / 20) * 20;
    } else {
        minY = 0;
        maxY = Math.ceil((maxY * 1.10) / 20) * 20;
    }

    const toX = (d) => pad.left + ((d - minX) / Math.max(1e-6, maxX - minX)) * pw;
    const toY = (p) => pad.top + ((maxY - p) / Math.max(1e-6, maxY - minY)) * ph;

    // グリッド線・目盛
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = '#94a3b8';

    // Y軸グリッド＆目盛 (右揃えでY軸線左側に整列)
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; ++i) {
        const v = minY + ((maxY - minY) * i) / 4;
        const y = toY(v);
        ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + pw, y); ctx.stroke();
        ctx.fillText(v.toFixed(0), pad.left - 6, y);
    }

    // X軸グリッド＆目盛 (中央揃えでX軸線下部に整列)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 4; ++i) {
        const d = minX + ((maxX - minX) * i) / 4;
        const x = toX(d);
        ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + ph); ctx.stroke();
        const txt = Math.abs(maxX - minX) < 12 ? d.toFixed(1) : d.toFixed(0);
        ctx.fillText(txt, x, pad.top + ph + 4);
    }

    // 原点基準線 (P=0 および δ=0)
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1;
    if (minY < 0 && maxY > 0) {
        const y0 = toY(0);
        ctx.beginPath(); ctx.moveTo(pad.left, y0); ctx.lineTo(pad.left + pw, y0); ctx.stroke();
    }
    if (minX < 0 && maxX > 0) {
        const x0 = toX(0);
        ctx.beginPath(); ctx.moveTo(x0, pad.top); ctx.lineTo(x0, pad.top + ph); ctx.stroke();
    }

    // 理論基準線描画ヘルパー（ラベル同士の縦方向重なりを自動回避）
    const placedLabelYs = [];
    const drawRefLine = (val, color, dash, label, alignRight) => {
        if (!(val > minY && val < maxY)) return;
        const y = toY(val);
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + pw, y);
        ctx.stroke();
        ctx.setLineDash([]);

        let labelY = y - 6;
        for (const py of placedLabelYs) {
            if (Math.abs(labelY - py) < 11) {
                labelY = y + 8;
            }
        }
        labelY = Math.max(pad.top + 6, Math.min(pad.top + ph - 6, labelY));
        placedLabelYs.push(labelY);

        ctx.fillStyle = color;
        ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = alignRight ? 'right' : 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, alignRight ? (pad.left + pw - 3) : (pad.left + 4), labelY);
        ctx.restore();
    };

    // 全塑性耐力 Pp・降伏荷重 Py・弾性座屈荷重 Pcr1
    if (Pp > 1) {
        drawRefLine(Pp, '#10b981', [5, 3], `Pp=${Pp.toFixed(0)}kN`, false);
        if (minY < -0.5 * Pp) {
            drawRefLine(-Pp, 'rgba(16, 185, 129, 0.65)', [5, 3], `-Pp`, false);
        }
    }
    if (Py > 1 && Math.abs(Pp - Py) / Math.max(Pp, 1) > 0.06) {
        drawRefLine(Py, 'rgba(167, 139, 250, 0.80)', [2, 3], `Py=${Py.toFixed(0)}kN`, false);
    }
    if (pcr1 > 1 && pcr1 <= maxY * 0.99) {
        drawRefLine(pcr1, '#f59e0b', [4, 4], `Pcr1=${pcr1.toFixed(0)}kN`, true);
    }

    // プロット領域クリッピング内で履歴曲線を描画
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, pw, ph);
    ctx.clip();

    // 同一プリセットの前回比較曲線（ゴースト）
    if (state.curveHistory.length > 1) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.48)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        state.curveHistory.forEach((pt, idx) => {
            const x = toX(getPointX(pt)), y = toY(pt.load);
            if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();
    }

    // 今回の曲線
    if (state.curveCurrent.length > 0) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.3;
        ctx.beginPath();
        state.curveCurrent.forEach((pt, idx) => {
            const x = toX(getPointX(pt)), y = toY(pt.load);
            if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();

        const last = state.curveCurrent[state.curveCurrent.length - 1];
        ctx.fillStyle = '#f43f5e';
        ctx.beginPath();
        ctx.arc(toX(getPointX(last)), toY(last.load), 3.8, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.restore();

    // プロット外枠
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad.left, pad.top, pw, ph);

    // 軸タイトル（目盛と完全に分離した位置に配置）
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('P [kN]', 4, 4);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const xAxisTitle = state.chartXMode === 'load' ? '載荷点変位 δ_load [mm]' : '下フランジ中央たわみ δ_bot [mm]';
    ctx.fillText(xAxisTitle, pad.left + pw * 0.5, h - 2);
}

// =========================================================================
// UI 更新 & Web Worker 通信
// =========================================================================
const els = {
    status: document.getElementById('statusBadge'),
    presetDesc: document.getElementById('presetDesc'),
    stiffToggle: document.getElementById('chkStiffener'),
    braceToggle: document.getElementById('chkBrace'),
    impSelect: document.getElementById('selImperfection'),
    scaleSlider: document.getElementById('rngScale'),
    scaleVal: document.getElementById('valScale'),
    ampSlider: document.getElementById('rngBuckAmp'),
    ampVal: document.getElementById('valBuckAmp'),
    btnAuto: document.getElementById('btnAuto'),
    // [2026-12-31] 追加: ロック制御対象ボタンの参照
    btnStepPlus: document.getElementById('btnStepPlus'),
    btnStepMinus: document.getElementById('btnStepMinus'),
    btnReset: document.getElementById('btnReset'),
    btnChartX: document.getElementById('btnChartX'),
    btnExportCsv: document.getElementById('btnExportCsv'),
    valP: document.getElementById('valP'),
    valDefl: document.getElementById('valDefl'),
    valPeak: document.getElementById('valPeak'),
    valUx: document.getElementById('valUx'),
    valTwist: document.getElementById('valTwist'),
    valVm: document.getElementById('valVm'),
    valPeeq: document.getElementById('valPeeq'),
    valPcr: document.getElementById('valPcr'),
    valPerf: document.getElementById('valPerf'),
};

function setStatus(text, kind = 'idle') {
    els.status.textContent = text;
    els.status.dataset.kind = kind;
}

// [2026-12-31] 追加: 計算中・メッシュ生成中・自動載荷中のモデル／条件変更をUIレベルで完全ロック
function isModelLocked() {
    return !state.wasmReady || state.busy || state.autoRunning;
}

function syncControlLock() {
    const locked = isModelLocked();
    document.querySelectorAll('[data-preset], [data-buck]').forEach((btn) => {
        btn.disabled = locked;
    });
    els.stiffToggle.disabled = locked;
    els.braceToggle.disabled = locked;
    els.impSelect.disabled = locked;
    els.btnStepPlus.disabled = locked;
    els.btnStepMinus.disabled = locked;
    els.btnReset.disabled = locked;
    // 自動載荷ボタンは「自動載荷中の一時停止」のみ許可し、Wasm読込中・メッシュ生成中・単発計算中は無効化
    els.btnAuto.disabled = !state.wasmReady || (state.busy && !state.autoRunning);
}

function updateTelemetryUI() {
    const t = state.telemetry;
    els.valP.textContent = `${t[0].toFixed(1)} kN`;
    els.valDefl.textContent = `${t[1].toFixed(2)} mm`;
    els.valPeak.textContent = `${t[3].toFixed(1)} kN`;
    els.valUx.textContent = `${t[4] >= 0 ? '+' : ''}${t[4].toFixed(1)} mm`;
    els.valTwist.textContent = `${t[5] >= 0 ? '+' : ''}${t[5].toFixed(1)}°`;
    els.valVm.textContent = `${t[6].toFixed(0)} MPa`;
    els.valPeeq.textContent = `${(t[7] * 100).toFixed(2)} %`;
    els.valPcr.textContent = `${t[8].toFixed(1)} / ${t[9].toFixed(0)} kN`;
    els.valPerf.textContent = `${Math.round(t[13])} DOF | ${state.lastComputeMs.toFixed(0)} ms (it=${Math.round(t[14])}, LU=${Math.round(t[15])})`;
    drawLoadDeflectionChart();
}

const worker = new Worker('./steel_fem_worker.js');

worker.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === 'loaded') {
        state.wasmReady = true;
        setStatus('Wasm 準備完了', 'ok');
        initSelectedPreset(true);
        return;
    }

    if (msg.type === 'error') {
        state.busy = false;
        state.autoRunning = false;
        els.btnAuto.textContent = '▶ 自動載荷';
        syncControlLock();
        setStatus(`エラー: ${msg.message}`, 'err');
        return;
    }

    if (msg.type === 'inited') {
        state.busy = false;
        state.lastComputeMs = msg.computeMs;

        // 同一プリセット内の条件切替時のみ前回曲線を比較履歴として残し、別プリセット切替時はクリア
        const samePreset = (state.presetId === state.lastActivePresetId);
        if (samePreset) {
            if (state.curveCurrent.length > 2) {
                state.curveHistory = state.curveCurrent.slice();
            }
        } else {
            state.curveHistory = [];
            state.lastActivePresetId = state.presetId;
        }
        state.curveCurrent = [{ step: 0, deflBot: 0, deflLoad: 0, load: 0, ux: 0, twist: 0, maxVm: 0, maxPeeq: 0 }];

        applyMeshData(msg, true, false);
        rebuildLabRig(state.telemetry);
        if (!samePreset || !beamMesh) {
            setCameraPreset(1);
        }
        updateTelemetryUI();

        // 座屈プレビュー表示中に補剛条件を切り替えた場合は新条件の座屈モードを自動再描画
        if (state.pendingBucklingRestore >= 0) {
            const m = state.pendingBucklingRestore;
            state.pendingBucklingRestore = -1;
            state.bucklingPreviewMode = m;
            syncBucklingButtons();
            state.busy = true;
            syncControlLock();
            worker.postMessage({ type: 'previewBuckling', modeIdx: m, ampMm: state.bucklingAmpMm });
            return;
        }

        state.bucklingPreviewMode = -1;
        syncBucklingButtons();
        syncControlLock();
        setStatus(`初期化完了 (${msg.computeMs.toFixed(0)} ms)`, 'ok');
        return;
    }

    if (msg.type === 'stepDone') {
        state.busy = false;
        state.lastComputeMs = msg.computeMs;
        if (msg.rc !== 0) {
            state.autoRunning = false;
            els.btnAuto.textContent = '▶ 自動載荷';
            syncControlLock();
            setStatus(`ステップ未収束 (rc=${msg.rc}) — 現状維持`, 'warn');
            return;
        }
        applyMeshData(msg, false, false);
        state.curveCurrent.push({
            step: state.curveCurrent.length,
            deflBot: state.telemetry[1],
            deflLoad: state.telemetry[2],
            load: state.telemetry[0],
            ux: state.telemetry[4],
            twist: state.telemetry[5],
            maxVm: state.telemetry[6],
            maxPeeq: state.telemetry[7],
        });
        updateTelemetryUI();

        const maxDisp = state.telemetry[22] || 40;
        if (state.autoRunning) {
            if (state.telemetry[2] >= maxDisp) {
                state.autoRunning = false;
                els.btnAuto.textContent = '▶ 自動載荷';
                syncControlLock();
                setStatus('最大変位に到達', 'ok');
            } else {
                syncControlLock();
                requestAnimationFrame(() => requestStep(state.telemetry[21] || 1.0));
            }
        } else {
            syncControlLock();
            setStatus(`解析完了 (${msg.computeMs.toFixed(0)} ms)`, 'ok');
        }
        return;
    }

    if (msg.type === 'resetDone') {
        state.busy = false;
        state.bucklingPreviewMode = -1;
        syncBucklingButtons();
        if (state.curveCurrent.length > 2) {
            state.curveHistory = state.curveCurrent.slice();
        }
        state.curveCurrent = [{ step: 0, deflBot: 0, deflLoad: 0, load: 0, ux: 0, twist: 0, maxVm: 0, maxPeeq: 0 }];
        applyMeshData(msg, false, false);
        updateTelemetryUI();
        syncControlLock();
        setStatus('リセット完了', 'ok');
        return;
    }

    if (msg.type === 'frameUpdated') {
        state.busy = false;
        applyMeshData(msg, false, false);
        updateTelemetryUI();
        syncControlLock();
        return;
    }

    if (msg.type === 'bucklingPreview') {
        state.busy = false;
        applyMeshData(msg, false, true);
        syncControlLock();
        setStatus(`座屈モード ${msg.modeIdx + 1} プレビュー表示中`, 'info');
        return;
    }
};

function initSelectedPreset(usePresetDefaults) {
    // [2026-12-31] 改修: ロック中は再初期化を抑止
    if (isModelLocked()) return;
    state.autoRunning = false;
    els.btnAuto.textContent = '▶ 自動載荷';

    const meta = PRESET_META[state.presetId];
    els.presetDesc.textContent = `${meta.subtitle} — ${meta.desc}`;

    if (usePresetDefaults) {
        state.pendingBucklingRestore = -1;
        state.imperfectionRatio = meta.defaultImp;
        state.enableLoadStiffeners = meta.defaultStiff;
        state.enableFullLateralBrace = meta.defaultBrace;
        els.stiffToggle.checked = Boolean(meta.defaultStiff);
        els.braceToggle.checked = Boolean(meta.defaultBrace);
        els.impSelect.value = String(meta.defaultImp);
    } else {
        // 補剛切替時、座屈プレビュー中なら同じモードをそのまま再描画
        state.pendingBucklingRestore = state.bucklingPreviewMode;
    }

    state.busy = true;
    syncControlLock();
    setStatus('メッシュ生成・座屈解析中...', 'busy');
    worker.postMessage({
        type: 'initPreset',
        presetId: state.presetId,
        imperfectionRatio: state.imperfectionRatio,
        enableLoadStiffeners: state.enableLoadStiffeners,
        enableFullLateralBrace: state.enableFullLateralBrace,
        deformationScale: state.deformationScale,
        displayMode: state.displayMode,
    });
}

function requestStep(deltaDispMm) {
    if (!state.wasmReady || state.busy) return;
    if (state.bucklingPreviewMode >= 0) {
        state.bucklingPreviewMode = -1;
        syncBucklingButtons();
    }
    state.busy = true;
    syncControlLock();
    setStatus(`解析中 (${deltaDispMm > 0 ? '+' : ''}${deltaDispMm.toFixed(1)} mm)...`, 'busy');
    worker.postMessage({
        type: 'step',
        deltaDispMm,
        displayMode: state.displayMode,
    });
}

function syncBucklingButtons() {
    document.querySelectorAll('[data-buck]').forEach((btn) => {
        const m = Number(btn.dataset.buck);
        btn.classList.toggle('active', m === state.bucklingPreviewMode);
    });
}

// =========================================================================
// イベントバインディング
// =========================================================================
// [2026-12-31] 改修: 計算中・初期化中のプリセット／条件変更を状態書換え前にブロック
document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
        if (isModelLocked()) return;
        state.presetId = Number(btn.dataset.preset);
        document.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('active', b === btn));
        initSelectedPreset(true);
    });
});

els.stiffToggle.addEventListener('change', () => {
    if (isModelLocked()) {
        els.stiffToggle.checked = Boolean(state.enableLoadStiffeners);
        return;
    }
    state.enableLoadStiffeners = els.stiffToggle.checked ? 1 : 0;
    initSelectedPreset(false);
});
els.braceToggle.addEventListener('change', () => {
    if (isModelLocked()) {
        els.braceToggle.checked = Boolean(state.enableFullLateralBrace);
        return;
    }
    state.enableFullLateralBrace = els.braceToggle.checked ? 1 : 0;
    initSelectedPreset(false);
});
els.impSelect.addEventListener('change', () => {
    if (isModelLocked()) {
        els.impSelect.value = String(state.imperfectionRatio);
        return;
    }
    state.imperfectionRatio = Number(els.impSelect.value);
    initSelectedPreset(false);
});

els.btnAuto.addEventListener('click', () => {
    if (state.autoRunning) {
        state.autoRunning = false;
        els.btnAuto.textContent = '▶ 自動載荷';
        syncControlLock();
        return;
    }
    if (!state.wasmReady || state.busy) return;
    state.autoRunning = true;
    els.btnAuto.textContent = '⏸ 一時停止';
    syncControlLock();
    requestStep(state.telemetry[21] || 1.0);
});

els.btnStepPlus.addEventListener('click', () => {
    if (isModelLocked()) return;
    requestStep(state.telemetry[21] || 1.0);
});

els.btnStepMinus.addEventListener('click', () => {
    if (isModelLocked()) return;
    requestStep(-(state.telemetry[21] || 1.0));
});

els.btnReset.addEventListener('click', () => {
    if (isModelLocked()) return;
    state.busy = true;
    syncControlLock();
    worker.postMessage({ type: 'reset', deformationScale: state.deformationScale, displayMode: state.displayMode });
});

function exportCurveToCsv() {
    if (!state.curveCurrent || state.curveCurrent.length <= 1) {
        setStatus('出力できる載荷データがありません（先に載荷を実行してください）', 'warn');
        return;
    }

    const t = state.telemetry;
    const meta = PRESET_META[state.presetId] || PRESET_META[0];
    const { Py, Pp } = computeSectionReferenceLoads(t);
    const loadingType = t[20] > 0.5 ? '4-point (L/3)' : '3-point (midspan)';
    const stiffText = t[26] > 0.5 ? 'ON' : 'OFF';
    const braceText = t[27] > 0.5 ? 'ON' : 'OFF';
    const impVal = t[28] || 0;
    const impText = impVal > 1e-9 ? `L/${Math.round(1.0 / impVal)}` : '0';

    const lines = [
        '# © 2026 FEM Steel Beam Web Simulator | Architectural Mathematics Lab., Kindai Univ. | ※商用利用は禁止しております。',
        `# Preset: ${meta.title} (${meta.subtitle})`,
        `# Geometry: H=${(t[18] * 1e3).toFixed(1)}mm, B=${(t[19] * 1e3).toFixed(1)}mm, tw=${(t[25] * 1e3).toFixed(2)}mm, tf=${(t[24] * 1e3).toFixed(2)}mm, L=${t[16].toFixed(2)}m, fy=${t[23].toFixed(0)}MPa, Loading=${loadingType}`,
        `# Conditions: LoadStiffener=${stiffText}, LateralBrace=${braceText}, Imperfection=${impText}`,
        `# ReferenceLoads: Py=${Py.toFixed(2)}kN, Pp=${Pp.toFixed(2)}kN, Pcr1=${t[8].toFixed(2)}kN, Pcr2=${t[9].toFixed(2)}kN, Pcr3=${t[10].toFixed(2)}kN`,
        'Step,TargetDisp_Load_mm,Deflection_Bot_mm,Load_kN,LateralDisp_ux_mm,TwistAngle_deg,MaxVonMises_MPa,MaxPEEQ_pct',
    ];

    for (const pt of state.curveCurrent) {
        lines.push([
            pt.step,
            pt.deflLoad.toFixed(4),
            pt.deflBot.toFixed(4),
            pt.load.toFixed(4),
            (pt.ux ?? 0).toFixed(4),
            (pt.twist ?? 0).toFixed(4),
            (pt.maxVm ?? 0).toFixed(2),
            ((pt.maxPeeq ?? 0) * 100.0).toFixed(4),
        ].join(','));
    }

    // Excel での日本語文字化けを防ぐため UTF-8 BOM 付きで出力
    const csvText = '\uFEFF' + lines.join('\r\n') + '\r\n';
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const fname = `steel_beam_P${state.presetId}_stiff${stiffText}_brace${braceText}_${stamp}.csv`;

    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    setStatus(`CSV を保存しました (${state.curveCurrent.length - 1} ステップ)`, 'ok');
}

els.btnChartX.addEventListener('click', () => {
    state.chartXMode = (state.chartXMode === 'bot') ? 'load' : 'bot';
    els.btnChartX.textContent = state.chartXMode === 'bot' ? '横軸: 下縁δ' : '横軸: 載荷点δ';
    drawLoadDeflectionChart();
});

els.btnExportCsv.addEventListener('click', exportCurveToCsv);

document.querySelectorAll('[data-field]').forEach((btn) => {
    btn.addEventListener('click', () => {
        state.displayMode = Number(btn.dataset.field);
        state.bucklingPreviewMode = -1;
        syncBucklingButtons();
        document.querySelectorAll('[data-field]').forEach((b) => b.classList.toggle('active', b === btn));
        if (state.wasmReady && !state.busy) {
            state.busy = true;
            syncControlLock();
            worker.postMessage({ type: 'refreshDisplay', displayMode: state.displayMode });
        }
    });
});

document.getElementById('chkContour').addEventListener('change', (e) => {
    state.contourEnabled = e.target.checked;
    if (beamMesh && state.bucklingPreviewMode < 0) {
        beamMesh.material = state.contourEnabled ? beamMaterialContour : beamMaterialSteel;
    }
});

document.getElementById('chkGhost').addEventListener('change', (e) => {
    state.ghostEnabled = e.target.checked;
    if (ghostLine) ghostLine.visible = state.ghostEnabled;
});

document.getElementById('chkRig').addEventListener('change', (e) => {
    state.rigEnabled = e.target.checked;
    rigGroup.visible = state.rigEnabled;
});

els.scaleSlider.addEventListener('input', () => {
    state.deformationScale = Number(els.scaleSlider.value);
    els.scaleVal.textContent = `${state.deformationScale.toFixed(1)}x`;
    if (state.wasmReady && !state.busy && state.bucklingPreviewMode < 0) {
        state.busy = true;
        syncControlLock();
        worker.postMessage({ type: 'setScale', scale: state.deformationScale });
    }
});

document.querySelectorAll('[data-buck]').forEach((btn) => {
    btn.addEventListener('click', () => {
        if (isModelLocked()) return;
        const m = Number(btn.dataset.buck);
        state.bucklingPreviewMode = m;
        syncBucklingButtons();
        state.busy = true;
        syncControlLock();
        if (m < 0) {
            worker.postMessage({ type: 'refreshDisplay', displayMode: state.displayMode });
        } else {
            worker.postMessage({ type: 'previewBuckling', modeIdx: m, ampMm: state.bucklingAmpMm });
        }
    });
});

els.ampSlider.addEventListener('input', () => {
    state.bucklingAmpMm = Number(els.ampSlider.value);
    els.ampVal.textContent = `${state.bucklingAmpMm.toFixed(0)} mm`;
    if (state.wasmReady && !state.busy && state.bucklingPreviewMode >= 0) {
        state.busy = true;
        syncControlLock();
        worker.postMessage({ type: 'previewBuckling', modeIdx: state.bucklingPreviewMode, ampMm: state.bucklingAmpMm });
    }
});

document.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => setCameraPreset(Number(btn.dataset.cam)));
});

window.addEventListener('keydown', (e) => {
    if (e.key === '1') setCameraPreset(1);
    else if (e.key === '2') setCameraPreset(2);
    else if (e.key === '3') setCameraPreset(3);
    else if (e.key === '4') setCameraPreset(4);
});

const mainEl = document.getElementById('main');
const chartOverlayEl = document.getElementById('chartOverlay');
const mobileChartSlotEl = document.getElementById('mobileChartSlot');
const mobileMediaQuery = window.matchMedia('(max-width: 820px)');
let lastIsMobileLayout = null;

function handleViewportResize() {
    const w = viewport.clientWidth;
    const h = viewport.clientHeight;
    if (w > 0 && h > 0) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
    }
    drawLoadDeflectionChart();
}

function syncResponsiveLayout(adjustCamera = false) {
    const isMobile = mobileMediaQuery.matches;
    const targetParent = isMobile ? mobileChartSlotEl : mainEl;
    if (chartOverlayEl && targetParent && chartOverlayEl.parentElement !== targetParent) {
        targetParent.appendChild(chartOverlayEl);
    }
    const modeChanged = (lastIsMobileLayout !== null && lastIsMobileLayout !== isMobile);
    lastIsMobileLayout = isMobile;

    requestAnimationFrame(() => {
        handleViewportResize();
        if ((adjustCamera || modeChanged) && beamMesh) {
            setCameraPreset(state.currentCameraView || 1);
        }
    });
}

if (typeof mobileMediaQuery.addEventListener === 'function') {
    mobileMediaQuery.addEventListener('change', () => syncResponsiveLayout(true));
} else if (typeof mobileMediaQuery.addListener === 'function') {
    mobileMediaQuery.addListener(() => syncResponsiveLayout(true));
}

if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => handleViewportResize());
    ro.observe(viewport);
    if (chartOverlayEl) ro.observe(chartOverlayEl);
}

window.addEventListener('resize', handleViewportResize);
window.addEventListener('orientationchange', () => {
    setTimeout(() => syncResponsiveLayout(true), 120);
});

syncResponsiveLayout(false);

// 描画ループ
function animate() {
    requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
}
animate();

// Wasm ロード開始
syncControlLock();
setStatus('Wasm 読み込み中...', 'busy');
worker.postMessage({ type: 'load' });