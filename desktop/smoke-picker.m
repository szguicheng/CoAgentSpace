#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <assert.h>

extern int coagent_pick_folder(char *, size_t);

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        // Simulate a disconnected Open and Save Panel service in this test process only.
        method_setImplementation(class_getClassMethod(NSOpenPanel.class, @selector(openPanel)),
            imp_implementationWithBlock(^id(id panel) { return nil; }));
        __block int prompts = 0;
        method_setImplementation(class_getInstanceMethod(NSAlert.class, @selector(runModal)),
            imp_implementationWithBlock(^NSModalResponse(NSAlert *alert) {
                assert(NSThread.isMainThread);
                if (++prompts == 1) return NSAlertSecondButtonReturn;
                [(NSTextField *)alert.accessoryView setStringValue:@"/tmp/Project 目录"];
                return NSAlertFirstButtonReturn;
            }));
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char path[4096];
            assert(coagent_pick_folder(path, sizeof(path)) == 0);
            assert(coagent_pick_folder(path, sizeof(path)) == 1);
            assert(strcmp(path, "/tmp/Project 目录") == 0);
            exit(0);
        });
        [NSApp run];
    }
    return 1;
}
