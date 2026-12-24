#import <AppKit/AppKit.h>

static NSString *askForPath(void) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"The macOS folder picker is unavailable";
    alert.informativeText = @"Paste a folder path below, or quit and reopen CoAgentSpace to try the picker again.";
    NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 340, 24)];
    field.placeholderString = @"~/Projects/My project";
    alert.accessoryView = field;
    alert.window.initialFirstResponder = field;
    [alert addButtonWithTitle:@"Open"];
    [alert addButtonWithTitle:@"Cancel"];
    if ([alert runModal] != NSAlertFirstButtonReturn) return nil;
    return field.stringValue.stringByExpandingTildeInPath;
}

// Called from the workspace worker. AppKit can return nil if its panel service disconnects.
int coagent_pick_folder(char *path, size_t capacity) {
    __block int result = 0;
    dispatch_sync(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            NSOpenPanel *panel = [NSOpenPanel openPanel];
            NSString *selection;
            if (panel) {
                panel.message = @"Open a workspace";
                panel.canChooseDirectories = YES;
                panel.canChooseFiles = NO;
                panel.canCreateDirectories = YES;
                panel.allowsMultipleSelection = NO;
                if ([panel runModal] != NSModalResponseOK) return;
                selection = panel.URL.path;
            } else {
                selection = askForPath();
                if (!selection) return;
            }
            result = selection.isAbsolutePath &&
                [selection getCString:path maxLength:capacity encoding:NSUTF8StringEncoding] ? 1 : -1;
        }
    });
    return result;
}
