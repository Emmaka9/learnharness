// The `node` executable for Android. libnode.so is Node.js itself; this only
// enters it. A separate process (instead of node inside the app's process)
// keeps a server crash from closing the app and lets child_process.fork()
// work, because process.execPath is a real Node binary.
namespace node {
int Start(int argc, char* argv[]);
}

int main(int argc, char* argv[]) {
	return node::Start(argc, argv);
}
