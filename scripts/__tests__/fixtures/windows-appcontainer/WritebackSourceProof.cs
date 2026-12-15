using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using CodexImSuite.WindowsIsolation;
using Guard = CodexImSuite.WindowsIsolation.WorkspaceProjectionOwner.WritebackSourceGuard;

internal static class WritebackSourceProof
{
    internal static async Task<int> VerifyAsync(string root, string node)
    {
        root = Path.GetFullPath(root);
        Program.ValidateFixtureRoot(root);
        var project = Directory.CreateDirectory(Path.Combine(root, "project")).FullName;
        var parent = Directory.CreateDirectory(Path.Combine(project, "folder")).FullName;
        var input = Path.Combine(parent, "\u4e2d\u6587.bin");
        const string relative = "folder/\u4e2d\u6587.bin";
        byte[] data = [0, 128, 255, 1];
        File.WriteAllBytes(input, data);
        var fileHash = Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
        var review = Path.Combine(root, "scratch", "isolation", new string('a', 32), "lease");
        var blobDirectory = Directory.CreateDirectory(Path.Combine(review, "review-blobs")).FullName;
        byte[] next = [255, 0, 129, 4];
        var nextHash = Convert.ToHexString(SHA256.HashData(next)).ToLowerInvariant();
        var blob = Path.Combine(blobDirectory, nextHash + ".bin");
        File.WriteAllBytes(blob, next);
        var (rootId, parentId, inputId, leaseId) = await Identities(node, project, parent, input, review) switch
        {
            [var p, var d, var f, var l] => (p, d, f, l), _ => throw new Exception("node_identity_missing"),
        };
        var ancestors = new Dictionary<string, WritebackFileIdentity> { [""] = rootId, ["folder"] = parentId };
        var before = new WritebackSourceEntry(WritebackEntryKind.File, inputId, data.Length, fileHash);
        var replace = new WritebackSourceSelection(relative, before, WritebackEntryKind.File);
        var add = new WritebackSourceSelection("folder/new.bin", null, WritebackEntryKind.File);
        var remove = new WritebackSourceSelection(relative, before, null);
        var removeParent = new WritebackSourceSelection("folder", new(WritebackEntryKind.Directory, parentId), null);
        var lease = new WritebackCandidateLease(review, leaseId);
        var nextFile = new WritebackCandidateFile(next.Length, nextHash);
        var boundReplace = replace with { Candidate = nextFile };
        var boundAdd = add with { Candidate = nextFile };
        var rows = new List<object>();
        void Case(string mode, Action check)
        {
            try { check(); rows.Add(new { mode, passed = true, error = (string?)null }); }
            catch (Exception error) { rows.Add(new { mode, passed = false, error = (string?)error.Message }); Environment.ExitCode = 1; }
        }
        Case("SourcePinned", () =>
        {
            using (Guard.Prepare(project, ancestors, [replace, add]))
            {
                Denied(() => { using var _ = new FileStream(input, FileMode.Open, FileAccess.Write); });
                Denied(() => File.Move(input, input + ".moved"));
                Denied(() => Directory.Move(parent, parent + ".moved"));
                Check(!File.Exists(Path.Combine(parent, "new.bin")), "guard_created_destination");
            }
            File.Move(input, input + ".moved");
            File.Move(input + ".moved", input);
            Check(File.ReadAllBytes(input).SequenceEqual(data), "guard_mutated_project");
        });
        Case("SameLengthConflict", () =>
        {
            File.WriteAllBytes(input, [1, 2, 3, 4]);
            try { Reject(() => Guard.Prepare(project, ancestors, [replace]), "writeback_source_conflict"); }
            finally { File.WriteAllBytes(input, data); }
        });
        Case("IdentityConflict", () =>
        {
            File.Move(input, input + ".original");
            File.WriteAllBytes(input, data);
            try { Reject(() => Guard.Prepare(project, ancestors, [replace]), "writeback_source_conflict"); }
            finally { File.Delete(input); File.Move(input + ".original", input); }
        });
        Case("AncestorIdentityConflict", () => Reject(() => Guard.Prepare(project,
            new Dictionary<string, WritebackFileIdentity>(ancestors) { ["folder"] = rootId }, [replace]), "writeback_source_conflict"));
        Case("OccupiedAddition", () => Reject(() => Guard.Prepare(project, ancestors,
            [new("folder/" + Path.GetFileName(input), null, WritebackEntryKind.File)]), "writeback_source_conflict"));
        Case("DestructiveDirectory", () => { using var _ = Guard.Prepare(project, ancestors, [removeParent, remove]); });
        Case("UnselectedChild", () =>
        {
            var extra = Path.Combine(parent, "keep.bin"); File.WriteAllBytes(extra, data);
            try { Reject(() => Guard.Prepare(project, ancestors, [remove, removeParent]), "writeback_source_conflict"); }
            finally { Check(File.ReadAllBytes(extra).SequenceEqual(data), "guard_mutated_unselected_child"); File.Delete(extra); }
        });
        Case("VirtualParent", () =>
        {
            using var _ = Guard.Prepare(project, ancestors, [new(relative, before, WritebackEntryKind.Directory),
                new(relative + "/child.bin", null, WritebackEntryKind.File)]);
        });
        Case("ProtectedOrAliased", () =>
        {
            foreach (var target in new[] { "folder/.git/config", "folder/secret.txt:stream", "folder/../other", "folder/COM\u00b9.txt", "folder/.ENV" })
                Reject(() => Guard.Prepare(project, ancestors, [new(target, null, WritebackEntryKind.File)]), "writeback_invalid_plan");
            Reject(() => Guard.Prepare(project, ancestors, [add, add with { RelativePath = "folder/NEW.BIN" }]), "writeback_invalid_plan");
        });
        Case("HardLink", () =>
        {
            var link = Path.Combine(parent, "alias.bin");
            Check(CreateHardLinkW(link, input, IntPtr.Zero), "hardlink_setup_failed");
            try { Reject(() => Guard.Prepare(project, ancestors, [replace]), "projection_hardlink"); }
            finally { File.Delete(link); }
        });
        Case("RedirectedParent", () =>
        {
            var outside = Directory.CreateDirectory(Path.Combine(root, "outside")).FullName;
            var alias = Path.Combine(project, "redir");
            var start = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
            foreach (var arg in new[] { "/d", "/c", "mklink", "/J", alias, outside }) start.ArgumentList.Add(arg);
            using var cmd = Process.Start(start)!;
            Check(cmd.WaitForExit(5000) && cmd.ExitCode == 0, "junction_setup_failed");
            Reject(() => Guard.Prepare(project, new Dictionary<string, WritebackFileIdentity> { [""] = rootId, ["redir"] = parentId },
                [new("redir/escaped.bin", null, WritebackEntryKind.File)]), "projection_redirected");
            Check(!File.Exists(Path.Combine(outside, "escaped.bin")), "guard_touched_redirect_target");
        });
        Case("CandidateAndBeforePinned", () =>
        {
            using (var guard = Guard.PrepareInputs(project, ancestors, [boundReplace, boundAdd], lease))
            {
                Denied(() => { using var _ = new FileStream(blob, FileMode.Open, FileAccess.Write); });
                Denied(() => File.Move(blob, blob + ".moved"));
                Denied(() => Directory.Move(blobDirectory, blobDirectory + ".moved"));
                using var beforeStaging = new MemoryStream();
                using var afterStaging = new MemoryStream();
                guard.CopyBeforeToStaging(relative, beforeStaging);
                guard.CopyCandidateToStaging(relative, afterStaging);
                guard.CopyCandidateToStaging(boundAdd.RelativePath, afterStaging);
                Check(beforeStaging.ToArray().SequenceEqual(data), "before_stage_bytes_changed");
                Check(afterStaging.ToArray().SequenceEqual(next.Concat(next)), "candidate_stage_bytes_changed");
                Reject(() => { guard.CopyCandidateToStaging("folder/unselected", Stream.Null); return guard; }, "writeback_invalid_plan");
            }
            Check(File.ReadAllBytes(input).SequenceEqual(data) && File.ReadAllBytes(blob).SequenceEqual(next), "staging_mutated_inputs");
        });
        Case("CandidateBlobChanged", () =>
        {
            File.WriteAllBytes(blob, data);
            try { Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace], lease), "writeback_candidate_conflict"); }
            finally { File.WriteAllBytes(blob, next); }
            File.Move(input, input + ".movable");
            File.Move(input + ".movable", input);
        });
        Case("CandidateLeaseChanged", () => Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace], lease with { Identity = parentId }),
            "writeback_candidate_conflict"));
        Case("CandidatePlanMismatch", () =>
        {
            Reject(() => Guard.PrepareInputs(project, ancestors, [replace], lease), "writeback_invalid_plan");
            Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace], null), "writeback_invalid_plan");
            Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace, boundAdd with { Candidate = nextFile with { Bytes = 1 } }], lease),
                "writeback_invalid_plan");
            Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace with { Candidate = new(0, "../other.bin") }], lease), "writeback_invalid_plan");
            using var guard = Guard.PrepareInputs(project, ancestors, [remove], candidateLease: null);
            Reject(() => { guard.CopyCandidateToStaging(relative, Stream.Null); return guard; }, "writeback_invalid_plan");
        });
        Case("CandidateHardLink", () =>
        {
            var alias = blob + ".alias";
            Check(CreateHardLinkW(@"\\?\" + alias, @"\\?\" + blob, IntPtr.Zero), "candidate_hardlink_setup_failed");
            try { Reject(() => Guard.PrepareInputs(project, ancestors, [boundReplace], lease), "writeback_candidate_conflict"); }
            finally { File.Delete(alias); }
        });
        var passed = Environment.ExitCode == 0;
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(new { passed, results = rows }));
        return passed ? 0 : 1;
    }

    private static void Check(bool value, string name) { if (!value) throw new Exception(name); }
    private static void Reject(Func<Guard> action, string code)
    {
        try { using var _ = action(); } catch (WindowsIsolationException e) when (e.Code == code) { return; }
        throw new Exception("expected_rejection_" + code);
    }
    private static void Denied(Action action)
    {
        try { action(); } catch (IOException) { return; } catch (UnauthorizedAccessException) { return; }
        throw new Exception("source_handle_failed_to_block_mutation");
    }
    internal static async Task<WritebackFileIdentity[]> Identities(string node, params string[] paths)
    {
        var start = new ProcessStartInfo(node) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
        start.ArgumentList.Add("-e");
        start.ArgumentList.Add("const fs=require('node:fs');console.log(JSON.stringify(process.argv.slice(1).map(p=>{const s=fs.lstatSync(p,{bigint:true});return {Device:String(s.dev),Inode:String(s.ino)};}))); ");
        foreach (var arg in paths) start.ArgumentList.Add(arg);
        using var process = Process.Start(start)!;
        var output = process.StandardOutput.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        Check(process.ExitCode == 0, "node_identity_probe_failed");
        return JsonSerializer.Deserialize<WritebackFileIdentity[]>(await output) ?? throw new Exception("node_identity_missing");
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateHardLinkW(string file, string existing, IntPtr security);
}
