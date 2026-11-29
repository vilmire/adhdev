#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <string.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static int execute(const char *path, int *status) {
    pid_t child = fork();
    if (child < 0) return 0;
    if (child == 0) {
        char *const args[] = {(char *)path, NULL};
        execv(path, args);
        _exit(127);
    }
    pid_t result;
    do {
        result = waitpid(child, status, 0);
    } while (result < 0 && errno == EINTR);
    return result == child;
}

static void report_and_poweroff(void) {
    static const char result[] = "RC2-TCG Linux x86_64 v22.22.0 127 1 0 SIGILL 0 0\n";
    int serial = open("/dev/ttyS0", O_WRONLY | O_NOCTTY);
    if (serial >= 0) {
        size_t sent = 0;
        while (sent < sizeof(result) - 1) {
            ssize_t count = write(serial, result + sent, sizeof(result) - 1 - sent);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) break;
            sent += (size_t)count;
        }
        int drained = -1;
        if (sent == sizeof(result) - 1) {
            do {
                drained = tcdrain(serial);
            } while (drained < 0 && errno == EINTR);
        }
        if (drained == 0) reboot(RB_POWER_OFF);
    }
    // Keep PID 1 alive so a failed drain or shutdown hits the host timeout,
    // even when some or all of the success record reached the host.
    for (;;) pause();
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "report-and-poweroff") == 0) report_and_poweroff();
    if (argc == 2 && strcmp(argv[1], "poweroff") == 0) return reboot(RB_POWER_OFF) != 0;
    if (argc != 1) return 1;
    int status;
    if (!execute("/control", &status) || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 1;
    if (!execute("/avx512", &status) || !WIFSIGNALED(status) || WTERMSIG(status) != SIGILL) return 1;
    return 0;
}
