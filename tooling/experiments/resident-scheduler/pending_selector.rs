// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

use std::cell::{Cell, RefCell};

const CAPACITY: usize = 1000;
const SLOT_MASK: usize = 1023;
const MAX_ATTEMPTS: usize = 32;
const PRIORITIES: [i32; 6] = [200, 150, 100, 50, 0, -50];
const ORDINARY_GROUP: usize = 4;

#[derive(Clone, Copy, Default)]
struct Slot {
    handle: u32,
    order: u64,
    group: Option<usize>,
    eligible: bool,
}

struct Arena {
    slots: [Slot; CAPACITY],
    buckets: [Vec<usize>; PRIORITIES.len()],
    cursors: [u32; PRIORITIES.len()],
    insertion_order: u64,
    input: Cell<[u32; MAX_ATTEMPTS]>,
    output: [u32; MAX_ATTEMPTS],
}

impl Arena {
    fn new() -> Self {
        Self {
            slots: [Slot::default(); CAPACITY],
            buckets: Default::default(),
            cursors: [0; PRIORITIES.len()],
            insertion_order: 0,
            input: Cell::new([0; MAX_ATTEMPTS]),
            output: [0; MAX_ATTEMPTS],
        }
    }

    fn slot_index(handle: u32) -> usize {
        handle as usize & SLOT_MASK
    }

    fn group(&self, handle: u32) -> Option<usize> {
        let slot = self.slots.get(Self::slot_index(handle))?;
        if slot.handle != handle {
            return None;
        }
        slot.group
    }

    fn insert(&mut self, handle: u32, priority: i32) -> bool {
        let index = Self::slot_index(handle);
        let Some(slot) = self.slots.get_mut(index) else {
            return false;
        };
        let Some(group) = PRIORITIES.iter().position(|&value| value == priority) else {
            return false;
        };
        if handle <= SLOT_MASK as u32 || slot.group.is_some() || handle <= slot.handle {
            return false;
        }
        self.insertion_order += 1;
        *slot = Slot {
            handle,
            order: self.insertion_order,
            group: Some(group),
            eligible: true,
        };
        self.buckets[group].push(index);
        true
    }

    fn set_eligible(&mut self, handle: u32, eligible: bool) -> bool {
        let Some(group) = self.group(handle) else {
            return false;
        };
        let index = Self::slot_index(handle);
        let slot = &mut self.slots[index];
        if slot.eligible == eligible {
            return true;
        }
        slot.eligible = eligible;
        let order = slot.order;
        let bucket = &mut self.buckets[group];
        let at = bucket.partition_point(|&position| self.slots[position].order < order);
        if eligible {
            bucket.insert(at, index);
        } else {
            bucket.remove(at);
        }
        true
    }

    fn replace(&mut self, previous: u32, next: u32) -> bool {
        let index = Self::slot_index(previous);
        if next <= previous || Self::slot_index(next) != index || !self.set_eligible(previous, true)
        {
            return false;
        }
        self.slots[index].handle = next;
        true
    }

    fn remove(&mut self, handle: u32) -> bool {
        if !self.set_eligible(handle, false) {
            return false;
        }
        self.slots[Self::slot_index(handle)].group = None;
        true
    }

    fn attempt(&mut self, handle: u32) -> bool {
        let Some(group) = self.group(handle) else {
            return false;
        };
        if !self.slots[Self::slot_index(handle)].eligible {
            return false;
        }
        self.cursors[group] = handle;
        true
    }

    fn select(&mut self, higher_priority_successes: u32, interrupted_priority: i32) -> usize {
        let mut groups = [0; PRIORITIES.len()];
        let mut groups_len = 0;
        for (group, bucket) in self.buckets.iter().enumerate() {
            if !bucket.is_empty() {
                groups[groups_len] = group;
                groups_len += 1;
            }
        }
        let groups = &groups[..groups_len];
        let interrupted = groups
            .iter()
            .position(|&group| PRIORITIES[group] == interrupted_priority);
        let start = interrupted.unwrap_or_else(|| {
            if higher_priority_successes >= 2 && groups.iter().any(|&group| group < ORDINARY_GROUP)
            {
                return groups
                    .iter()
                    .position(|&group| group == ORDINARY_GROUP)
                    .unwrap_or(0);
            }
            0
        });
        let mut written = 0;
        for index in 0..groups_len {
            let group = groups[(start + index) % groups_len];
            let bucket = &self.buckets[group];
            let cursor = self.cursors[group];
            let slot = self.slots[Self::slot_index(cursor)];
            let offset = if slot.handle == cursor && slot.eligible {
                bucket.partition_point(|&position| self.slots[position].order < slot.order) + 1
            } else {
                0
            };
            let quota = bucket
                .len()
                .min(MAX_ATTEMPTS.saturating_sub(written + groups_len - index - 1));
            for count in 0..quota {
                self.output[written] = self.slots[bucket[(offset + count) % bucket.len()]].handle;
                written += 1;
            }
        }
        written
    }

    fn reset(&mut self) {
        for slot in &mut self.slots {
            slot.group = None;
            slot.eligible = false;
        }
        for bucket in &mut self.buckets {
            bucket.clear();
        }
        self.cursors.fill(0);
        self.insertion_order = 0;
    }
}

thread_local! {
    static ARENA: RefCell<Arena> = RefCell::new(Arena::new());
}

#[unsafe(no_mangle)]
pub extern "C" fn insert(handle: u32, priority: i32) -> bool {
    ARENA.with_borrow_mut(|arena| arena.insert(handle, priority))
}

#[unsafe(no_mangle)]
pub extern "C" fn replace(previous: u32, next: u32) -> bool {
    ARENA.with_borrow_mut(|arena| arena.replace(previous, next))
}

#[unsafe(no_mangle)]
pub extern "C" fn remove(handle: u32) -> bool {
    ARENA.with_borrow_mut(|arena| arena.remove(handle))
}

#[unsafe(no_mangle)]
pub extern "C" fn set_eligible(handle: u32, eligible: u32) -> bool {
    eligible <= 1 && ARENA.with_borrow_mut(|arena| arena.set_eligible(handle, eligible == 1))
}

#[unsafe(no_mangle)]
pub extern "C" fn attempt(handle: u32) -> bool {
    ARENA.with_borrow_mut(|arena| arena.attempt(handle))
}

#[unsafe(no_mangle)]
pub extern "C" fn select(successes: u32, interrupted_priority: i32) -> usize {
    ARENA.with_borrow_mut(|arena| arena.select(successes, interrupted_priority))
}

#[unsafe(no_mangle)]
pub extern "C" fn reset() {
    ARENA.with_borrow_mut(Arena::reset);
}

#[unsafe(no_mangle)]
pub extern "C" fn input_ptr() -> *mut u32 {
    ARENA.with_borrow(|arena| arena.input.as_ptr().cast())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u32 {
    ARENA.with_borrow(|arena| arena.output.as_ptr())
}

/// Copy-only boundary over the recorded exact-order result using the same output view.
#[unsafe(no_mangle)]
pub extern "C" fn copy_recorded(len: usize) -> usize {
    if len > MAX_ATTEMPTS {
        return 0;
    }
    ARENA.with_borrow_mut(|arena| {
        arena.output[..len].copy_from_slice(&arena.input.get()[..len]);
    });
    len
}
