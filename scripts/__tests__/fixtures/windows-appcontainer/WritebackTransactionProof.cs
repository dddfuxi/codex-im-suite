using System.Globalization;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using CodexImSuite.WindowsIsolation;
using Guard = CodexImSuite.WindowsIsolation.WorkspaceProjectionOwner.WritebackSourceGuard;

internal static class WritebackTransactionProof
{
    private const string Claim = "cccccccccccccccccccccccccccccccc";
    private static readonly string PlanHash = new('d', 64);
    private static readonly byte[] Before = [0, 255, 128, 1, 9];
    private static readonly byte[] After = [128, 2, 3];
    private static readonly Dictionary<string, (string Marker, int Index)> Crashes = new(StringComparer.Ordinal)
    {
        ["CrashBeforeFirstIntent"] = ("prepared", -1), ["CrashBeforeMutation"] = ("attempt", 0),
        ["CrashAfterEditBeforeStep"] = ("before_step", 0), ["CrashAfterEdit"] = ("step", 0),
        ["CrashAfterMove"] = ("moved", 1), ["CrashAfterCreate"] = ("created", 2),
        ["CrashAfterCreateConcurrent"] = ("created", 2), ["CrashAfterCreateNamedStream"] = ("created", 2),
        ["CrashAfterCreateUnknownIdentity"] = ("created", 2),
        ["CrashAfterNested"] = ("step", 4), ["CrashAfterNestedConflict"] = ("step", 4),
        ["CrashAfterUnattemptedChild"] = ("step", 3), ["CrashAfterConversion"] = ("step", 4),
        ["CrashTamperedPrepared"] = ("step", 0), ["CrashRecoveryAlreadyStarted"] = ("step", 0),
        ["CrashDirectoryBeforeParent"] = ("step", 0), ["CrashDirectoryAfterMove"] = ("moved", 2),
        ["CrashDirectoryAfterConversion"] = ("step", 2), ["CrashDirectoryRetainedConflict"] = ("step", 2),
    };

    internal static async Task<int> VerifyAsync(string root, string node)
    {
        root = Path.GetFullPath(root);
        Program.ValidateFixtureRoot(root);
        var rows = new List<object>();
        var passed = true;
        foreach (var mode in new[] { "MixedCommit", "CollisionRollback", "NestedRollback", "TypeChangeRollback", "JournalCollision", "ExpiredClaim",
            "DirectoryRemovalCommit", "DirectoryConversionCommit", "DirectoryConversionRollback", "DirectoryIncompleteSelection", "DirectoryUnexpectedChild" }.Concat(Crashes.Keys))
        {
            try
            {
                if (Crashes.ContainsKey(mode)) await VerifyCrash(Path.Combine(root, mode), node, mode);
                else if (mode.StartsWith("Directory", StringComparison.Ordinal)) await VerifyDirectoryCase(Path.Combine(root, mode), node, mode);
                else await VerifyCase(Path.Combine(root, mode), node, mode);
                rows.Add(new { mode, passed = true, error = (string?)null });
            }
            catch (Exception error) { rows.Add(new { mode, passed = false, error = (string?)error.ToString() }); passed = false; }
        }
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(new { passed, results = rows }));
        return passed ? 0 : 1;
    }

    internal static async Task<int> RunCrashChildAsync(string root, string node, string mode)
    {
        if (!Crashes.TryGetValue(mode, out var checkpoint)) return 64;
        root = Path.GetFullPath(root);
        Program.ValidateFixtureRoot(root);
        if (mode.StartsWith("CrashDirectory", StringComparison.Ordinal))
        {
            var fixture = await MakeDirectoryCase(root, node);
            var planBytes = SealDirectoryPlan(fixture, fixture.Entries);
            using var directoryGuard = Guard.PrepareTransaction(fixture.Project, fixture.Directories, fixture.Entries, fixture.Lease);
            directoryGuard.ApplyTransaction(Claim, Hash(planBytes), DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds(), planBytes,
                (marker, index) => PauseAtCrashCheckpoint(checkpoint, marker, index));
            return 1;
        }
        var project = Directory.CreateDirectory(Path.Combine(root, "project")).FullName;
        var review = Directory.CreateDirectory(Path.Combine(root, "scratch", "isolation", new string('a', 32), "lease")).FullName;
        var blobs = Directory.CreateDirectory(Path.Combine(review, "review-blobs")).FullName;
        var edit = Path.Combine(project, "a-edit.bin");
        var remove = Path.Combine(project, "b-remove.bin");
        File.WriteAllBytes(edit, Before);
        File.WriteAllBytes(remove, Before);
        File.WriteAllText(remove + ":metadata", "retained-stream");
        var ids = await WritebackSourceProof.Identities(node, project, review, edit, remove);
        var candidate = new WritebackCandidateFile(After.Length, Hash(After));
        File.WriteAllBytes(Path.Combine(blobs, candidate.Sha256 + ".bin"), After);
        var directories = new Dictionary<string, WritebackFileIdentity> { [""] = ids[0] };
        var lease = new WritebackCandidateLease(review, ids[1]);
        WritebackSourceEntry Pre(int index) => new(WritebackEntryKind.File, ids[index], Before.Length, Hash(Before));
        var entries = new List<WritebackSourceSelection> {
            new("a-edit.bin", Pre(2), WritebackEntryKind.File, candidate),
            new("b-remove.bin", Pre(3), mode == "CrashAfterConversion" ? WritebackEntryKind.Directory : null),
            new("c-add.bin", null, WritebackEntryKind.File, candidate),
            new("d-tree", null, WritebackEntryKind.Directory),
            new("d-tree/leaf.bin", null, WritebackEntryKind.File, candidate),
        };
        if (mode == "CrashAfterConversion") entries.Add(new("b-remove.bin/leaf.bin", null, WritebackEntryKind.File, candidate));
        var plan = JsonSerializer.SerializeToUtf8Bytes(new { projectRoot = project, directories, entries, candidateLease = lease },
            new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase) } });
        using var guard = Guard.PrepareTransaction(project, directories, entries, lease);
        guard.ApplyTransaction(Claim, Hash(plan), DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds(), plan,
            (marker, index) => PauseAtCrashCheckpoint(checkpoint, marker, index));
        return 1;
    }

    private static async Task VerifyCrash(string root, string node, string mode)
    {
        Directory.CreateDirectory(root);
        var launch = new ProcessStartInfo(Environment.ProcessPath!) {
            UseShellExecute = false, RedirectStandardOutput = true, CreateNoWindow = true,
        };
        foreach (var arg in new[] { typeof(Program).Assembly.Location, root, node, "--writeback-crash-child", mode })
            launch.ArgumentList.Add(arg);
        using var child = Process.Start(launch) ?? throw new Exception("crash_child_unavailable");
        var stage = Path.Combine(root, "scratch", "isolation", new string('a', 32), "lease", "writeback-" + Claim);
        var lockFile = Path.Combine(stage, "owner.lock");
        try
        {
            Check(await child.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)) == "checkpoint", "crash_checkpoint_unavailable");
            try { using var shared = File.Open(lockFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None); throw new Exception("writer_lock_not_exclusive"); }
            catch (IOException error) when ((error.HResult & 0xffff) == 32) { }
        }
        finally
        {
            if (!child.HasExited) child.Kill();
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        }
        using (await WaitForReleasedLock(lockFile)) { }
        using var prepared = JsonDocument.Parse(Read(Path.Combine(stage, "prepared.json")));
        Check(prepared.RootElement.GetProperty("schema").GetString() == "cti-workspace-writeback/v2", "crash_journal_version");
        var digest = Hash(Read(Path.Combine(stage, "intent-plan.json")));
        Check(prepared.RootElement.GetProperty("inputPlanSha256").GetString() == digest, "crash_intent_missing");
        Check(!new[] { "committed.json", "rolled_back.json", "recovery_required.json" }.Any(name => File.Exists(Path.Combine(stage, name))), "crash_produced_terminal");
        if (mode.StartsWith("CrashDirectory", StringComparison.Ordinal))
        {
            await VerifyDirectoryCrash(root, node, mode, stage, digest);
            return;
        }
        Check(Read(Path.Combine(stage, "before-00.bin")).SequenceEqual(Before), "crash_before_image_missing");
        var project = Path.Combine(root, "project");
        var edit = Path.Combine(project, "a-edit.bin");
        var remove = Path.Combine(project, "b-remove.bin");
        var add = Path.Combine(project, "c-add.bin");
        bool Marker(string phase, int index) => File.Exists(Path.Combine(stage, $"{phase}-{index:D2}.json"));
        var editStarted = mode != "CrashBeforeFirstIntent";
        var editWritten = editStarted && mode != "CrashBeforeMutation";
        var editCompleted = editWritten && mode != "CrashAfterEditBeforeStep";
        Check(Marker("attempt", 0) == editStarted && Marker("step", 0) == editCompleted, "crash_edit_evidence");
        Check(Read(edit).SequenceEqual(editWritten ? After : Before), "crash_edit_bytes");
        if (Crashes[mode].Index >= 1)
        {
            var saved = Path.Combine(stage, "original-01.bin");
            Check(Marker("attempt", 1) && !File.Exists(remove) && Read(saved).SequenceEqual(Before)
                && File.ReadAllText(saved + ":metadata") == "retained-stream", "crash_move_evidence");
            Check(Marker("step", 1) == (mode != "CrashAfterMove"), "crash_move_completion");
        }
        else Check(File.Exists(remove) && !Marker("attempt", 1), "crash_touched_unattempted_move");
        if (mode.StartsWith("CrashAfterCreate", StringComparison.Ordinal))
        {
            Check(Marker("attempt", 2) && Marker("object", 2) && !Marker("step", 2) && Read(add).Length == 0, "crash_create_evidence");
            using var marker = JsonDocument.Parse(Read(Path.Combine(stage, "object-02.json")));
            var identities = await WritebackSourceProof.Identities(node, add);
            var identity = $"{uint.Parse(identities[0].Device, CultureInfo.InvariantCulture):X8}:{ulong.Parse(identities[0].Inode, CultureInfo.InvariantCulture):X16}";
            Check(marker.RootElement.GetProperty("createdIdentity").GetString() == identity, "crash_create_identity_not_bound");
        }
        else if (Crashes[mode].Index < 2)
            Check(!File.Exists(add) && !Marker("attempt", 2), "crash_touched_unattempted_create");

        var knownConflict = true;
        switch (mode)
        {
            case "CrashAfterCreateConcurrent": File.WriteAllText(edit, "user-later-edit"); break;
            case "CrashAfterCreateNamedStream": File.WriteAllText(add + ":user", "user-later-stream"); break;
            case "CrashAfterCreateUnknownIdentity": File.Delete(Path.Combine(stage, "object-02.json")); break;
            case "CrashAfterNestedConflict": File.WriteAllText(Path.Combine(project, "d-tree", "user.txt"), "keep-user-child"); break;
            case "CrashAfterUnattemptedChild": File.WriteAllText(Path.Combine(project, "d-tree", "leaf.bin"), "keep-unattempted-child"); break;
            case "CrashTamperedPrepared":
                File.WriteAllText(Path.Combine(stage, "prepared.json"), prepared.RootElement.GetRawText().Replace("before-00.bin", "before-99.bin", StringComparison.Ordinal));
                break;
            case "CrashRecoveryAlreadyStarted": File.WriteAllText(Path.Combine(stage, "recovery-started.json"), "{}"); break;
            default: knownConflict = false; break;
        }
        var lease = Path.GetDirectoryName(stage)!;
        var leaseId = (await WritebackSourceProof.Identities(node, lease))[0];
        var beforeUndo = Directory.EnumerateFiles(project, "*", SearchOption.AllDirectories)
            .ToDictionary(file => file, Read, StringComparer.Ordinal);
        if (knownConflict)
        {
            Expect("writeback_recovery_conflict", () => RestoreFixture(lease, leaseId, digest));
            Check(File.Exists(Path.Combine(stage, "recovery-started.json")) == (mode == "CrashRecoveryAlreadyStarted")
                && Directory.EnumerateFiles(project, "*", SearchOption.AllDirectories).Count() == beforeUndo.Count
                && beforeUndo.All(pair => Read(pair.Key).SequenceEqual(pair.Value)), "conflicted_recovery_changed_project");
            if (mode == "CrashAfterCreateNamedStream") Check(File.ReadAllText(add + ":user") == "user-later-stream", "conflicted_recovery_lost_stream");
            return;
        }
        var restored = RestoreFixture(lease, leaseId, digest);
        Check(restored is { Status: "rolled_back", Failure: "writeback_interrupted" }, "crash_recovery_failed_" + JsonSerializer.Serialize(restored));
        Check(Read(edit).SequenceEqual(Before) && Read(remove).SequenceEqual(Before)
            && File.ReadAllText(remove + ":metadata") == "retained-stream"
            && !File.Exists(add) && !Directory.Exists(Path.Combine(project, "d-tree")), "crash_recovery_did_not_restore_tree");
        if (beforeUndo.TryGetValue(add, out var generated))
            Check(Read(Path.Combine(stage, "recovery-object-02.bin")).SequenceEqual(generated), "crash_recovery_discarded_created_file");
        Check(File.Exists(Path.Combine(stage, "rolled_back.json")), "crash_recovery_no_terminal");
        using var plan = JsonDocument.Parse(Read(Path.Combine(stage, "intent-plan.json")));
        var actual = await WritebackSourceProof.Identities(node, edit, remove);
        for (var i = 0; i < 2; i++)
        {
            var identity = plan.RootElement.GetProperty("entries")[i].GetProperty("before").GetProperty("identity");
            Check(actual[i].Device == identity.GetProperty("device").GetString() && actual[i].Inode == identity.GetProperty("inode").GetString(),
                "crash_recovery_swapped_original_identity");
        }
        Expect("writeback_recovery_conflict", () => RestoreFixture(lease, leaseId, digest));
    }

    // This direct native proof operates only on its own fixture, without a channel or approval store.
    private static WritebackTransactionResult RestoreFixture(string lease, WritebackFileIdentity leaseId, string digest)
        => Guard.RestoreInterruptedTransaction(lease, leaseId, Claim, digest, Hash("native-proof-authorization"u8.ToArray()), () => true);

    private sealed record DirectoryCase(string Project, string Root, string Inner, string Leaf,
        WritebackCandidateLease Lease, Dictionary<string, WritebackFileIdentity> Directories, WritebackSourceSelection[] Entries);

    private static async Task<DirectoryCase> MakeDirectoryCase(string root, string node)
    {
        var project = Directory.CreateDirectory(Path.Combine(root, "project")).FullName;
        var originalRoot = Path.Combine(project, "tree");
        var inner = Directory.CreateDirectory(Path.Combine(originalRoot, "nested")).FullName;
        var leaf = Path.Combine(inner, "原件.bin");
        File.WriteAllBytes(leaf, Before);
        File.WriteAllText(leaf + ":metadata", "leaf-stream");
        File.WriteAllText(originalRoot + ":metadata", "directory-stream");
        var review = Directory.CreateDirectory(Path.Combine(root, "scratch", "isolation", new string('a', 32), "lease")).FullName;
        var blobs = Directory.CreateDirectory(Path.Combine(review, "review-blobs")).FullName;
        var candidate = new WritebackCandidateFile(After.Length, Hash(After));
        File.WriteAllBytes(Path.Combine(blobs, candidate.Sha256 + ".bin"), After);
        var ids = await WritebackSourceProof.Identities(node, project, review, originalRoot, inner, leaf);
        return new(project, originalRoot, inner, leaf, new(review, ids[1]),
            new() { [""] = ids[0], ["tree"] = ids[2], ["tree/nested"] = ids[3] },
            [
                new("tree", new(WritebackEntryKind.Directory, ids[2]), WritebackEntryKind.File, candidate),
                new("tree/nested", new(WritebackEntryKind.Directory, ids[3]), null),
                new("tree/nested/原件.bin", new(WritebackEntryKind.File, ids[4], Before.Length, Hash(Before)), null),
            ]);
    }

    private static byte[] SealDirectoryPlan(DirectoryCase fixture, IReadOnlyList<WritebackSourceSelection> entries)
        => JsonSerializer.SerializeToUtf8Bytes(new { projectRoot = fixture.Project, directories = fixture.Directories, entries, candidateLease = fixture.Lease },
            new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
                Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase) } });

    private static void PauseAtCrashCheckpoint((string Marker, int Index) expected, string marker, int index)
    {
        if ((marker, index) != expected) return;
        Console.WriteLine("checkpoint");
        Console.Out.Flush();
        // Test-only pause inside the writer; the coordinator kills the process.
        using var stopped = new ManualResetEvent(false);
        stopped.WaitOne(TimeSpan.FromSeconds(20));
        throw new Exception("coordinator_did_not_kill_fixture");
    }

    private static async Task VerifyDirectoryCase(string root, string node, string mode)
    {
        var fixture = await MakeDirectoryCase(root, node);
        var entries = fixture.Entries.ToList();
        var stage = Path.Combine(fixture.Lease.Directory, "writeback-" + Claim);
        var latePath = Path.Combine(fixture.Root, "later.txt");
        var collision = Path.Combine(fixture.Project, "z-collision");
        if (mode == "DirectoryIncompleteSelection")
        {
            entries.RemoveAt(2);
            Expect("writeback_source_conflict", () => Guard.PrepareTransaction(fixture.Project, fixture.Directories, entries, fixture.Lease).Dispose());
            Check(!Directory.Exists(stage) && Read(fixture.Leaf).SequenceEqual(Before), "directory_partial_selection_mutated_project");
            return;
        }
        if (mode == "DirectoryRemovalCommit") entries[0] = entries[0] with { After = null, Candidate = null };
        if (mode == "DirectoryConversionRollback") entries.Add(new("z-collision", null, WritebackEntryKind.File, entries[0].Candidate));
        var planBytes = SealDirectoryPlan(fixture, entries);
        WritebackTransactionResult result;
        using (var guard = Guard.PrepareTransaction(fixture.Project, fixture.Directories, entries, fixture.Lease))
        {
            result = guard.ApplyTransaction(Claim, Hash(planBytes), DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds(), planBytes,
                (marker, index) =>
                {
                    if (marker != "attempt") return;
                    if (mode == "DirectoryUnexpectedChild" && index == 2) File.WriteAllText(latePath, "keep-late-child");
                    if (mode == "DirectoryConversionRollback" && index == 3) File.WriteAllText(collision, "keep-collision");
                });
        }
        if (mode is "DirectoryConversionRollback" or "DirectoryUnexpectedChild")
        {
            Check(result.Status == "rolled_back" && result.Completed == (mode == "DirectoryUnexpectedChild" ? 2 : 3),
                "directory_rollback_failed_" + JsonSerializer.Serialize(result));
            Check((await WritebackSourceProof.Identities(node, fixture.Root, fixture.Inner, fixture.Leaf))
                .SequenceEqual(fixture.Entries.Take(3).Select(entry => entry.Before!.Identity)), "directory_rollback_changed_identity");
            Check(Read(fixture.Leaf).SequenceEqual(Before) && File.ReadAllText(fixture.Root + ":metadata") == "directory-stream"
                && File.ReadAllText(mode == "DirectoryUnexpectedChild" ? latePath : collision) == (mode == "DirectoryUnexpectedChild" ? "keep-late-child" : "keep-collision"),
                "directory_rollback_lost_contents");
            return;
        }
        Check(result is { Status: "committed", Completed: 3 }, "directory_commit_failed_" + JsonSerializer.Serialize(result));
        Check(mode == "DirectoryConversionCommit" ? Read(fixture.Root).SequenceEqual(After) : !Path.Exists(fixture.Root),
            "directory_target_after_commit_incorrect");
        var files = new[] { "original-02.bin", "original-01.bin", "original-00.bin" }.Select(name => Path.Combine(stage, name)).ToArray();
        Check((await WritebackSourceProof.Identities(node, files))
            .SequenceEqual(fixture.Entries.Take(3).Select(entry => entry.Before!.Identity)), "directory_commit_changed_identity");
        Check(!Directory.EnumerateFileSystemEntries(files[0]).Any() && !Directory.EnumerateFileSystemEntries(files[1]).Any()
            && File.ReadAllText(files[0] + ":metadata") == "directory-stream"
            && File.ReadAllText(files[2] + ":metadata") == "leaf-stream" && Read(files[2]).SequenceEqual(Before), "directory_commit_lost_originals");
    }

    private static async Task VerifyDirectoryCrash(string root, string node, string mode, string stage, string digest)
    {
        var lease = Path.GetDirectoryName(stage)!;
        var leaseId = (await WritebackSourceProof.Identities(node, lease))[0];
        var original = Path.Combine(root, "project", "tree");
        var nested = Path.Combine(original, "nested");
        var leaf = Path.Combine(nested, "原件.bin");
        var retainedRoot = Path.Combine(stage, "original-02.bin");
        Check(!Path.Exists(leaf) && Read(Path.Combine(stage, "original-00.bin")).SequenceEqual(Before), "crash_directory_child_not_retained");
        if (mode != "CrashDirectoryBeforeParent") Check(Directory.Exists(retainedRoot), "crash_directory_root_not_retained");
        if (mode == "CrashDirectoryRetainedConflict")
        {
            var conflict = Path.Combine(retainedRoot, "user.txt");
            File.WriteAllText(conflict, "retain-unknown-child");
            Expect("writeback_recovery_conflict", () => RestoreFixture(lease, leaseId, digest));
            Check(Read(original).SequenceEqual(After) && File.ReadAllText(conflict) == "retain-unknown-child"
                && !File.Exists(Path.Combine(stage, "recovery-started.json")), "directory_conflicted_recovery_mutated_project");
            return;
        }
        var restored = RestoreFixture(lease, leaseId, digest);
        Check(restored is { Status: "rolled_back", Failure: "writeback_interrupted" }, "crash_directory_recovery_failed_" + JsonSerializer.Serialize(restored));
        Check(Read(leaf).SequenceEqual(Before) && File.ReadAllText(leaf + ":metadata") == "leaf-stream"
            && File.ReadAllText(original + ":metadata") == "directory-stream", "crash_directory_recovery_lost_bytes");
        using var plan = JsonDocument.Parse(Read(Path.Combine(stage, "intent-plan.json")));
        var actual = await WritebackSourceProof.Identities(node, original, nested, leaf);
        for (var index = 0; index < actual.Length; index++)
        {
            var identity = plan.RootElement.GetProperty("entries")[index].GetProperty("before").GetProperty("identity");
            Check(actual[index].Device == identity.GetProperty("device").GetString()
                && actual[index].Inode == identity.GetProperty("inode").GetString(), "crash_directory_recovery_changed_identity");
        }
    }

    private static async Task<FileStream> WaitForReleasedLock(string file)
    {
        // The process exit notification can precede Windows closing all of its file handles.
        var wait = Stopwatch.StartNew();
        while (true)
        {
            try { return File.Open(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException error) when ((error.HResult & 0xffff) == 32 && wait.Elapsed < TimeSpan.FromSeconds(5))
            {
                await Task.Delay(30);
            }
        }
    }

    private static async Task VerifyCase(string root, string node, string mode)
    {
        var project = Directory.CreateDirectory(Path.Combine(root, "project")).FullName;
        var review = Directory.CreateDirectory(Path.Combine(root, "scratch", "isolation", new string('a', 32), "lease")).FullName;
        var blobs = Directory.CreateDirectory(Path.Combine(review, "review-blobs")).FullName;
        var bytes = new WritebackCandidateFile(After.Length, Hash(After));
        File.WriteAllBytes(Path.Combine(blobs, bytes.Sha256 + ".bin"), After);
        var edit = Path.Combine(project, "a-edit.bin");
        var remove = Path.Combine(project, "b-remove.bin");
        var convert = Path.Combine(project, "c-convert");
        var existingDirectory = Directory.CreateDirectory(Path.Combine(project, "z-existing")).FullName;
        foreach (var file in new[] { edit, remove, convert }) File.WriteAllBytes(file, Before);
        File.WriteAllText(edit + ":metadata", "keep-edit-stream");
        File.WriteAllText(remove + ":metadata", "keep-remove-stream");
        var ids = await WritebackSourceProof.Identities(node, project, review, edit, remove, convert, existingDirectory);
        var stage = Path.Combine(review, "writeback-" + Claim);
        var lease = new WritebackCandidateLease(review, ids[1]);
        var directories = new Dictionary<string, WritebackFileIdentity> { [""] = ids[0] };
        WritebackSourceEntry Pre(int index) => new(WritebackEntryKind.File, ids[index], Before.Length, Hash(Before));
        var entries = new List<WritebackSourceSelection> { new("a-edit.bin", Pre(2), WritebackEntryKind.File, bytes) };
        if (mode is "MixedCommit" or "CollisionRollback") entries.Add(new("b-remove.bin", Pre(3), null));
        if (mode == "MixedCommit")
        {
            entries.Add(new("c-convert", Pre(4), WritebackEntryKind.Directory));
            entries.Add(new("c-convert/child.bin", null, WritebackEntryKind.File, bytes));
            entries.Add(new("nested", null, WritebackEntryKind.Directory));
            entries.Add(new("nested/empty", null, WritebackEntryKind.Directory));
        }
        if (mode == "CollisionRollback") entries.Add(new("z-collision", null, WritebackEntryKind.File, bytes));
        if (mode is "NestedRollback" or "TypeChangeRollback")
        {
            var name = mode == "TypeChangeRollback" ? "c-convert" : "nested";
            entries.Add(new(name, mode == "TypeChangeRollback" ? Pre(4) : null, WritebackEntryKind.Directory));
            entries.Add(new(name + "/child.bin", null, WritebackEntryKind.File, bytes));
            entries.Add(new("z-existing/z-collision", null, WritebackEntryKind.File, bytes));
            directories.Add("z-existing", ids[5]);
        }
        var collision = mode is "NestedRollback" or "TypeChangeRollback" ? Path.Combine(existingDirectory, "z-collision") : Path.Combine(project, "z-collision");
        var deadline = DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds();
        WritebackTransactionResult? result = null;
        using (var guard = Guard.PrepareTransaction(project, directories, entries, lease))
        {
            if (mode is "CollisionRollback" or "NestedRollback" or "TypeChangeRollback") File.WriteAllText(collision, "concurrent-user-content");
            if (mode == "JournalCollision")
            {
                Directory.CreateDirectory(stage);
                File.WriteAllText(Path.Combine(stage, "keep.txt"), "existing-receipt");
                Expect("writeback_create_failed", () => guard.ApplyTransaction(Claim, PlanHash, deadline));
            }
            else if (mode == "ExpiredClaim") Expect("writeback_claim_expired", () => guard.ApplyTransaction(Claim, PlanHash, 1));
            else result = guard.ApplyTransaction(Claim, PlanHash, deadline);
            Expect("writeback_invalid_claim", () => guard.ApplyTransaction(Claim, PlanHash, deadline));
        }
        if (mode is "ExpiredClaim" or "JournalCollision")
        {
            Check(Read(edit).SequenceEqual(Before), "preparation_changed_project");
            if (mode == "JournalCollision") Check(File.ReadAllText(Path.Combine(stage, "keep.txt")) == "existing-receipt", "preparation_replaced_existing_journal");
            else Check(!Directory.Exists(stage), "expired_claim_created_journal");
            return;
        }
        var status = mode == "MixedCommit" ? "committed" : "rolled_back";
        Check(result?.Status == status, "unexpected_result_" + JsonSerializer.Serialize(result));
        Check(Read(Path.Combine(stage, "before-00.bin")).SequenceEqual(Before), "before_image_not_preserved");
        using var prepared = JsonDocument.Parse(Read(Path.Combine(stage, "prepared.json")));
        Check(prepared.RootElement.GetProperty("inputPlanSha256").GetString() == PlanHash, "prepared_not_bound_to_plan");
        using var step = JsonDocument.Parse(Read(Path.Combine(stage, "step-00.json")));
        var recordedId = $"{uint.Parse(ids[2].Device, CultureInfo.InvariantCulture):X8}:{ulong.Parse(ids[2].Inode, CultureInfo.InvariantCulture):X16}";
        Check(step.RootElement.GetProperty("afterIdentity").GetString() == recordedId, "step_receipt_lost_target_identity");
        using var terminal = JsonDocument.Parse(Read(Path.Combine(stage, status + ".json")));
        Check(terminal.RootElement.GetProperty("result").GetProperty("status").GetString() == status, "terminal_state_not_saved");
        var afterIds = await WritebackSourceProof.Identities(node, edit);
        Check(afterIds[0] == ids[2] && File.ReadAllText(edit + ":metadata") == "keep-edit-stream", "edited_object_metadata_replaced");
        if (mode == "MixedCommit")
        {
            Check(Read(edit).SequenceEqual(After) && !File.Exists(remove) && Read(Path.Combine(convert, "child.bin")).SequenceEqual(After)
                && Directory.Exists(Path.Combine(project, "nested", "empty")), "commit_source_mismatch");
            var original = Path.Combine(stage, "original-01.bin");
            Check(Read(original).SequenceEqual(Before) && File.ReadAllText(original + ":metadata") == "keep-remove-stream", "removed_object_not_retained");
            var originalIds = await WritebackSourceProof.Identities(node, original, Path.Combine(stage, "original-02.bin"));
            Check(originalIds[0] == ids[3] && originalIds[1] == ids[4], "original_id_changed");
        }
        else
        {
            Check(Read(edit).SequenceEqual(Before) && Read(remove).SequenceEqual(Before) && !Directory.Exists(Path.Combine(project, "nested"))
                && File.ReadAllText(collision) == "concurrent-user-content" && !File.Exists(Path.Combine(stage, "committed.json")), "rollback_changed_unrelated_or_failed_to_restore");
            Check(result!.Completed >= 2 && result.Failure == "writeback_create_failed", "rollback_did_not_exercise_partial_commit");
            var reverted = await WritebackSourceProof.Identities(node, remove);
            Check(reverted[0] == ids[3] && File.ReadAllText(remove + ":metadata") == "keep-remove-stream", "rollback_did_not_restore_original_object");
            if (mode == "TypeChangeRollback")
            {
                var restoredType = await WritebackSourceProof.Identities(node, convert);
                Check(restoredType[0] == ids[4] && Read(convert).SequenceEqual(Before), "rollback_did_not_restore_original_file_type");
            }
        }
    }

    private static byte[] Read(string path) => File.ReadAllBytes(path);
    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static void Check(bool ok, string message) { if (!ok) throw new Exception(message); }
    private static void Expect(string code, Action action)
    {
        try { action(); }
        catch (WindowsIsolationException error) when (error.Code == code) { return; }
        throw new Exception("expected_" + code);
    }
}
