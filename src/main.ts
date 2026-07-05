import './style.css'
import maplibregl from 'maplibre-gl';
import type { CustomLayerInterface, CustomRenderMethodInput } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import * as THREE from 'three';
import { TilesRenderer } from "3d-tiles-renderer";
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
// import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

let scene: THREE.Scene | undefined;
let camera: THREE.PerspectiveCamera | undefined;
let renderer: THREE.WebGLRenderer | undefined;
let mapInstance: maplibregl.Map | undefined;
let tiles: TilesRenderer | undefined;
let tilesCamera: THREE.PerspectiveCamera | undefined;

const map = new maplibregl.Map({
    container: 'map', // container id
    style: 'https://tile.openstreetmap.jp/styles/maptiler-toner-ja/style.json', // style URL
    center: [0, 0], // starting position [lng, lat]
    zoom: 1 // starting zoom
});

// map.on('load', () => {
//   // add mapterhorn
//   map.addSource('terrainSource', {
//     type: 'raster-dem',
//     url: 'https://tiles.mapterhorn.com/tilejson.json',
//     // encoding: 'terrarium',
//     // tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
//     // tileSize: 256,
//     // maxzoom: 15,
//     // minzoom: 1,
//   });
//   map.setTerrain({ source: 'terrainSource', exaggeration: 1.0 });
// })


// Convert Cartesian coordinates to latitude and longitude
function ecefToLngLatAlt(x: number, y: number, z: number) {
    const a = 6378137.0;
    const e2 = 6.69437999014e-3;
    const b = a * Math.sqrt(1 - e2);
    const ep2 = (a * a - b * b) / (b * b);

    const p = Math.sqrt(x * x + y * y);
    const th = Math.atan2(a * z, b * p);
    const lon = Math.atan2(y, x);
    const lat = Math.atan2(z + ep2 * b * Math.pow(Math.sin(th), 3), p - e2 * a * Math.pow(Math.cos(th), 3));
    const n = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
    const alt = p / Math.cos(lat) - n;

    return {
        lng: (lon * 180) / Math.PI,
        lat: (lat * 180) / Math.PI,
        alt,
    };
};

/**
 * Load 3D model
 * @param {string} url Model URL
 * @param {number} altOffset Model altitude offset (set appropriate value to align with the ground)
 */
async function load3dtiles(url: string, altOffset = 0) {
    let localTransform: THREE.Matrix4 | undefined;

    function getModelTransform(coord: [number, number, number], rotate: [number, number, number] = [Math.PI / 2, 0, 0]) {
        const modelAsMercatorCoordinate = maplibregl.MercatorCoordinate.fromLngLat([coord[0], coord[1]], coord[2]);
        return {
            translateX: modelAsMercatorCoordinate.x,
            translateY: modelAsMercatorCoordinate.y,
            translateZ: modelAsMercatorCoordinate.z,
            rotateX: rotate[0],
            rotateY: rotate[1],
            rotateZ: rotate[2],
            scale: modelAsMercatorCoordinate.meterInMercatorCoordinateUnits(),
        };
    }

    function updateLocalTransform(modelOrigin: [number, number, number] = [0, 0, 0]) {
        const modelTransform = getModelTransform(modelOrigin);
        const axisX = new THREE.Vector3(1, 0, 0);
        const axisY = new THREE.Vector3(0, 1, 0);
        const axisZ = new THREE.Vector3(0, 0, 1);
        const rotationX = new THREE.Matrix4().makeRotationAxis(axisX, modelTransform.rotateX);
        const rotationY = new THREE.Matrix4().makeRotationAxis(axisY, modelTransform.rotateY);
        const rotationZ = new THREE.Matrix4().makeRotationAxis(axisZ, modelTransform.rotateZ);
        const scaleVec = new THREE.Vector3(modelTransform.scale, -modelTransform.scale, modelTransform.scale);
        localTransform = new THREE.Matrix4()
            .makeTranslation(modelTransform.translateX, modelTransform.translateY, modelTransform.translateZ)
            .scale(scaleVec)
            .multiply(rotationX)
            .multiply(rotationY)
            .multiply(rotationZ);
    }

    // Initialize tiles
    function initTiles(url: string, sceneInst: THREE.Scene, cameraInst: THREE.PerspectiveCamera, rendererInst: THREE.WebGLRenderer) {
        const gltfLoader = new GLTFLoader();
        const dracoLoader = new DRACOLoader();
        dracoLoader.setDecoderPath("https://unpkg.com/three@0.183.0/examples/jsm/libs/draco/");
        gltfLoader.setDRACOLoader(dracoLoader);

        const ktx2Loader = new KTX2Loader();
        ktx2Loader.setTranscoderPath("https://unpkg.com/three@0.183.0/examples/jsm/libs/basis/");
        ktx2Loader.detectSupport(rendererInst);
        gltfLoader.setKTX2Loader(ktx2Loader);

        //gltfLoader.setMeshoptDecoder(MeshoptDecoder);

        const tilesRenderer = new TilesRenderer(url);
        tiles = tilesRenderer;
        tilesRenderer.group.name = "tiles";
        sceneInst.add(tilesRenderer.group);

        tilesRenderer.setCamera(cameraInst);
        tilesRenderer.setResolutionFromRenderer(cameraInst, rendererInst);

        tilesRenderer.manager.addHandler(/\.(gltf|glb)$/g, gltfLoader);

        let loadedTileSetHandled = false;
        // Adjust model matrix
        const loadTileSet = () => {
            if (loadedTileSetHandled) {
                tilesRenderer.removeEventListener("load-tileset", loadTileSet);
                return;
            }

            const sphere = new THREE.Sphere();
            tilesRenderer.getBoundingSphere(sphere);
            const center = sphere.center.clone();
            const root = tilesRenderer.root;
            if (!root) return;

            loadedTileSetHandled = true;

            const { lng, lat, alt } = ecefToLngLatAlt(center.x, center.y, center.z);
            map.jumpTo({ center: [lng, lat], zoom: 18, pitch: 60 });
            updateLocalTransform([lng, lat, alt + altOffset]);

            // ECEF から見た「東・北・上（ENU）」の回転を求める。行は [East, Up, -North]。
            // root.transform があればその列（East|North|Up）を使い、無い場合（PLATEAU等）は
            // バウンディングスフィア中心の緯度経度から ENU フレームを算出する。
            let rotationMat3;
            if (root.transform) {
                const m = root.transform;
                rotationMat3 = new THREE.Matrix3().set(m[0], m[1], m[2], m[8], m[9], m[10], -m[4], -m[5], -m[6]);
            } else {
                const lngR = lng * Math.PI / 180;
                const latR = lat * Math.PI / 180;
                const sl = Math.sin(lngR), cl = Math.cos(lngR), sf = Math.sin(latR), cf = Math.cos(latR);
                const east = [-sl, cl, 0];
                const north = [-sf * cl, -sf * sl, cf];
                const up = [cf * cl, cf * sl, sf];
                rotationMat3 = new THREE.Matrix3().set(
                    east[0], east[1], east[2],
                    up[0], up[1], up[2],
                    -north[0], -north[1], -north[2],
                );
            }
            const rotationMat4 = new THREE.Matrix4().setFromMatrix3(rotationMat3);
            const moveToOrigin = new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z);
            const finalMatrix = new THREE.Matrix4().multiplyMatrices(rotationMat4, moveToOrigin);

            tilesRenderer.group.matrix.copy(finalMatrix);
            tilesRenderer.group.matrixAutoUpdate = false;
            tilesRenderer.group.updateMatrixWorld(true);
        };
        tilesRenderer.addEventListener("load-tileset", loadTileSet);

        // Update matrix
        updateLocalTransform();
    }

    const customLayer: CustomLayerInterface = {
        id: "3d-tiles",
        type: "custom" ,
        renderingMode: "3d" ,
        onAdd(mapArg: maplibregl.Map, gl: WebGLRenderingContext | WebGL2RenderingContext) {
            camera = new THREE.PerspectiveCamera() ;
            scene = new THREE.Scene();

            const ambientLight = new THREE.AmbientLight(0xffffff, 1.5);
            scene.add(ambientLight);

            // 建物に陰影を付けて立体感を出す（上方やや斜めから照らす）
            const directionalLight = new THREE.DirectionalLight(0xffffff, 2.5);
            directionalLight.position.set(0.5, 1, 0.75);
            scene.add(directionalLight);

            mapInstance = mapArg;
            const canvas = mapArg.getCanvas();
            renderer = new THREE.WebGLRenderer({
                canvas,
                context: gl,
                antialias: true,
            });
            renderer.autoClear = false;

            tilesCamera = new THREE.PerspectiveCamera();

            initTiles(url, scene, tilesCamera, renderer)
        },
        render(_gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
            // Update camera matrix and render
            if (!camera || !renderer || !scene || !localTransform || !tilesCamera) return;
            camera.projectionMatrix.fromArray(args.defaultProjectionData.mainMatrix);
            camera.projectionMatrix.multiply(localTransform);

            const P = new THREE.Matrix4().fromArray(args.projectionMatrix);
            const invP = P.clone().invert();
            const V = new THREE.Matrix4().multiplyMatrices(invP, camera.projectionMatrix);

            tilesCamera.projectionMatrix.copy(P);
            tilesCamera.matrixWorldInverse.copy(V);
            tilesCamera.matrixWorld.copy(V).invert();

            renderer.resetState();
            renderer.render(scene, camera);
            if (tiles) tiles.update();
            mapInstance?.triggerRepaint();
        },
    };

    await map.once('style.load');
    map.addLayer(customLayer);
};

//load3dtiles("https://dev.smellman.org/static/plateau/osaka-test/tileset.json", 0);
load3dtiles("https://dev.smellman.org/static/plateau/tokyo23ku/tileset.json", 0);

