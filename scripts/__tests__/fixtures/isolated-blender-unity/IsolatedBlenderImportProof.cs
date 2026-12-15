using System;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEngine;

public static class IsolatedBlenderImportProof
{
    [Serializable] private class Model
    {
        public string path;
        public string texture;
        public int vertices;
        public int indices;
    }

    [Serializable] private class Report
    {
        public bool passed;
        public string unity;
        public Model[] models;
    }

    public static void Run()
    {
        try
        {
            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            var models = new[] { "GLB", "GLTF" }.Select(Verify).ToArray();
            var report = new Report { passed = true, unity = Application.unityVersion, models = models };
            File.WriteAllText(Path.Combine(Application.dataPath, "..", "unity-import-report.json"), JsonUtility.ToJson(report, true));
        }
        catch (Exception error)
        {
            Debug.LogException(error);
            EditorApplication.Exit(1);
        }
    }

    private static Model Verify(string format)
    {
        var folder = $"Assets/{format}/unity";
        var modelPath = $"{folder}/Model/asset.fbx";
        var model = AssetDatabase.LoadAssetAtPath<GameObject>(modelPath);
        if (model == null) throw new InvalidOperationException($"Unity could not load {modelPath}");
        var mesh = model.GetComponentsInChildren<MeshFilter>().Single().sharedMesh;
        if (mesh.vertexCount != 3 || mesh.GetIndexCount(0) != 3)
            throw new InvalidOperationException($"Unexpected mesh from {modelPath}");
        var material = model.GetComponentsInChildren<MeshRenderer>().Single().sharedMaterial;
        var texture = material != null ? material.mainTexture as Texture2D : null;
        var texturePath = AssetDatabase.GetAssetPath(texture);
        if (texture == null || texture.width != 2 || texture.height != 2 || !texturePath.StartsWith($"{folder}/Textures/"))
            throw new InvalidOperationException($"Unity did not bind the packaged texture for {modelPath}: {texturePath}");
        return new Model { path = modelPath, texture = texturePath, vertices = mesh.vertexCount, indices = (int)mesh.GetIndexCount(0) };
    }
}
