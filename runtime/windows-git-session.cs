using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading.Tasks;

namespace HomeAgent {
    public static partial class ProcessTree {
        // Reuse the PowerShell/compiler startup, never a Job, Git process, or
        // checkout. Only the Runner owns the control pipe. Each Git invocation
        // receives three fresh pipes, including EOF for an empty stdin.
        public static void RunGitSession(int parentPid) {
            foreach (int id in new int[] { -10, -11, -12 }) Check(SetHandleInformation(GetStdHandle(id), 1, 0));
            BinaryReader reader = new BinaryReader(Console.OpenStandardInput());
            BinaryWriter writer = new BinaryWriter(Console.OpenStandardOutput());
            while (true) {
                int header = reader.ReadInt32();
                if (header == 0) return;
                int length = reader.ReadInt32();
                if (header < 1 || header > 256 * 1024 || length < 0 || length > 8 * 1024 * 1024)
                    throw new InvalidDataException("Invalid Git request size");
                string[] fields = new UTF8Encoding(false, true).GetString(ReadExact(reader, header)).Split('\0');
                if (fields.Length < 3 || !Path.IsPathRooted(fields[0])) throw new InvalidDataException("Invalid Git request");
                byte[] data = ReadExact(reader, length);
                string[] args = new string[fields.Length - 2];
                Array.Copy(fields, 2, args, 0, args.Length);
                Environment.SetEnvironmentVariable("GIT_INDEX_FILE", fields[1].Length == 0 ? null : fields[1]);
                using (var stdin = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable))
                using (var stdout = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
                using (var stderr = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable)) {
                    Task[] pumps = null;
                    int code = Run("git.exe", args, parentPid, fields[0], stdin.ClientSafePipeHandle.DangerousGetHandle(),
                        stdout.ClientSafePipeHandle.DangerousGetHandle(), stderr.ClientSafePipeHandle.DangerousGetHandle(), delegate {
                            stdin.DisposeLocalCopyOfClientHandle();
                            stdout.DisposeLocalCopyOfClientHandle();
                            stderr.DisposeLocalCopyOfClientHandle();
                            pumps = new Task[] {
                                Task.Run(() => Forward(stdout, writer, 1)),
                                Task.Run(() => Forward(stderr, writer, -1)),
                                Task.Run(() => { using (stdin) { if (data.Length != 0) stdin.Write(data, 0, data.Length); } })
                            };
                        });
                    // Run has reaped the entire Job. Drain both pipes before
                    // acknowledging completion so commands cannot mix output.
                    Task.WaitAll(pumps);
                    writer.Write(0);
                    writer.Write(code);
                    writer.Flush();
                }
            }
        }
        static byte[] ReadExact(BinaryReader reader, int count) {
            byte[] bytes = reader.ReadBytes(count);
            if (bytes.Length != count) throw new EndOfStreamException();
            return bytes;
        }
        // Signed little-endian lengths: stdout positive, stderr negative,
        // zero followed by the exit code. Binary Git objects are not text.
        static void Forward(Stream source, BinaryWriter writer, int sign) {
            byte[] bytes = new byte[16384];
            int count;
            while ((count = source.Read(bytes, 0, bytes.Length)) != 0) {
                lock (writer) {
                    writer.Write(sign * count);
                    writer.Write(bytes, 0, count);
                    writer.Flush();
                }
            }
        }
    }
}
