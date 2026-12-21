#ifndef OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_SHIM_H
#define OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_SHIM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

int ocu_virtual_display_is_supported(void);

uint32_t ocu_virtual_display_create(const char *name, uint32_t width, uint32_t height, double refresh_rate, uint32_t serial, void **handle_out);

void ocu_virtual_display_destroy(void *handle);

#ifdef __cplusplus
}
#endif

#endif
