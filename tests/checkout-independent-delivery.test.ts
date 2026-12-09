import './setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ordersService } from '../src/server/services/orders.service';
import { ordersRepository } from '../src/server/repositories/orders.repository';
import { productsRepository } from '../src/server/repositories/products.repository';
import { branchesRepository } from '../src/server/repositories/branches.repository';
import { AuthContext } from '../src/server/auth/types';
import { createOrderSchema } from '../src/server/validation/orders';
import { isRealOrderEligible, mapApiOrderToFrontend, isValidUuid } from '../src/context/OrderContext';
import { Order } from '../src/types';

describe('ABPS Books — Independent Customer Delivery Suite', () => {
  const CUSTOMER_USER_ID = 'c1111111-1111-4111-8111-111111111111';
  const OTHER_CUSTOMER_ID = 'c2222222-2222-4222-8222-222222222222';
  const PRODUCT_ID_1 = 'a1111111-1111-4111-8111-111111111111';
  const PRODUCT_ID_OOS = 'a2222222-2222-4222-8222-222222222222';
  const BRANCH_ID_KHARACH = 'b1111111-1111-4111-8111-111111111111';
  const ORDER_ID_INDEPENDENT = 'd1111111-1111-4111-8111-111111111111';
  const ORDER_ID_BRANCH = 'd2222222-2222-4222-8222-222222222222';

  // Store original repository methods
  const origFindById = ordersRepository.findById;
  const origFindMany = ordersRepository.findMany;
  const origCreateOrderTx = ordersRepository.createOrderTx;
  const origProdFindById = productsRepository.findById;
  const origBranchFindById = branchesRepository.findById;

  afterEach(() => {
    ordersRepository.findById = origFindById;
    ordersRepository.findMany = origFindMany;
    ordersRepository.createOrderTx = origCreateOrderTx;
    productsRepository.findById = origProdFindById;
    branchesRepository.findById = origBranchFindById;
  });

  // --------------------------------------------------------------------------
  // 1. Independent Order Creation Without Branch
  // --------------------------------------------------------------------------
  describe('Independent Order Creation (No School Branch)', () => {
    it('successfully creates an order when branchId is omitted or null', async () => {
      let capturedTxInput: any = null;

      productsRepository.findById = (async (id: string) => {
        if (id === PRODUCT_ID_1) {
          return {
            id: PRODUCT_ID_1,
            title: 'Modern Mathematics Class 10',
            isbn: '978-0-123456-78-9',
            sku: 'MATH-10',
            publisher: 'NCERT',
            mrp: '350.00',
            sellingPrice: '315.00',
            bulkThreshold: 50,
            bulkDiscountPercent: '10',
            status: 'in_stock',
            isAbpsApproved: true,
            categoryIsActive: true,
          };
        }
        return null;
      }) as any;

      ordersRepository.createOrderTx = (async (input: any) => {
        capturedTxInput = input;
        return {
          id: ORDER_ID_INDEPENDENT,
          orderNumber: input.orderNumber,
          userId: input.userId,
          branchId: input.branchId, // should be null
          status: 'Pending',
          paymentStatus: 'Pending',
          paymentMethod: input.paymentMethod,
          subtotalAmount: input.subtotalAmount.toFixed(2),
          discountAmount: input.discountAmount.toFixed(2),
          shippingFee: input.shippingFee.toFixed(2),
          taxAmount: input.taxAmount.toFixed(2),
          totalAmount: input.totalAmount.toFixed(2),
          items: input.items,
          shippingAddress: input.shippingAddress,
        };
      }) as any;

      const customerCtx: AuthContext = {
        userId: CUSTOMER_USER_ID,
        email: 'customer@personal.com',
        role: 'customer',
        isStaff: false,
      };

      const result = await ordersService.createOrder(
        {
          userId: CUSTOMER_USER_ID,
          // branchId is omitted for independent customer home delivery
          paymentMethod: 'UPI',
          upiSubMethod: 'intent',
          upiApp: 'phonepe',
          customerNotes: 'Please ring the doorbell upon arrival',
          shippingAddress: {
            recipientName: 'Aarav Patel',
            recipientPhone: '9876543210',
            addressLine1: 'Flat 402, Shanti Nilayam Apartments',
            addressLine2: 'Station Road, Near Town Hall',
            landmark: 'Opposite Central Park',
            city: 'Ahmedabad',
            state: 'Gujarat',
            pincode: '380001',
          },
          items: [
            {
              productId: PRODUCT_ID_1,
              quantity: 2,
            },
          ],
        },
        customerCtx
      );

      // Verify transaction input stored NULL branchId without failing
      assert.ok(capturedTxInput, 'createOrderTx should have been invoked');
      assert.strictEqual(capturedTxInput.branchId, null);
      assert.strictEqual(capturedTxInput.userId, CUSTOMER_USER_ID);
      assert.strictEqual(capturedTxInput.shippingAddress.addressLine1, 'Flat 402, Shanti Nilayam Apartments');
      assert.strictEqual(capturedTxInput.shippingAddress.city, 'Ahmedabad');
      assert.strictEqual(capturedTxInput.shippingAddress.pincode, '380001');

      // Verify returned order has null branchId and accurate totals
      assert.strictEqual(result.id, ORDER_ID_INDEPENDENT);
      assert.strictEqual(result.branchId, null);
      assert.strictEqual(capturedTxInput.subtotalAmount, 700.0);
      assert.strictEqual(capturedTxInput.totalAmount, 630.0);
    });

    it('validates createOrderSchema successfully with optional and nullable branchId', () => {
      const validPayloadWithoutBranch = {
        userId: CUSTOMER_USER_ID,
        items: [{ productId: PRODUCT_ID_1, quantity: 1 }],
        shippingAddress: {
          recipientName: 'Aarav Patel',
          recipientPhone: '9876543210',
          addressLine1: '123 Main Street',
          city: 'Surat',
          state: 'Gujarat',
          pincode: '395001',
        },
      };

      const parsedNoBranch = createOrderSchema.parse(validPayloadWithoutBranch);
      assert.strictEqual(parsedNoBranch.branchId, undefined);

      const parsedNullBranch = createOrderSchema.parse({
        ...validPayloadWithoutBranch,
        branchId: null,
      });
      assert.strictEqual(parsedNullBranch.branchId, null);

      const parsedWithBranch = createOrderSchema.parse({
        ...validPayloadWithoutBranch,
        branchId: BRANCH_ID_KHARACH,
      });
      assert.strictEqual(parsedWithBranch.branchId, BRANCH_ID_KHARACH);
    });

    it('rejects createOrderSchema when branchId is an invalid non-UUID string', () => {
      assert.throws(
        () =>
          createOrderSchema.parse({
            userId: CUSTOMER_USER_ID,
            branchId: 'not-a-uuid',
            items: [{ productId: PRODUCT_ID_1, quantity: 1 }],
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '123 Main Street',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '395001',
            },
          }),
        (err: any) => {
          assert.match(err.message, /Valid branch ID must be a UUID/);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 2. Personal Delivery Address Validation Integrity
  // --------------------------------------------------------------------------
  describe('Personal Delivery Address Validation', () => {
    it('strictly rejects orders with missing or invalid personal address fields', () => {
      const basePayload = {
        userId: CUSTOMER_USER_ID,
        items: [{ productId: PRODUCT_ID_1, quantity: 1 }],
      };

      // Missing address line 1
      assert.throws(
        () =>
          createOrderSchema.parse({
            ...basePayload,
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '395001',
            },
          }),
        /Address line 1 is required/
      );

      // Missing city
      assert.throws(
        () =>
          createOrderSchema.parse({
            ...basePayload,
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '402 Shanti Nilayam',
              city: '',
              state: 'Gujarat',
              pincode: '395001',
            },
          }),
        /City is required/
      );

      // Invalid short PIN code
      assert.throws(
        () =>
          createOrderSchema.parse({
            ...basePayload,
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '402 Shanti Nilayam',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '123',
            },
          }),
        /Valid pincode required/
      );

      // Invalid recipient phone
      assert.throws(
        () =>
          createOrderSchema.parse({
            ...basePayload,
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '12345',
              addressLine1: '402 Shanti Nilayam',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '395001',
            },
          }),
        /Phone number too short|Invalid phone/
      );
    });
  });

  // --------------------------------------------------------------------------
  // 3. Catalog Stock & Invalid Product Rejections
  // --------------------------------------------------------------------------
  describe('Catalog Product Availability & Stock Rejections', () => {
    it('rejects order creation when product is out of stock in catalog', async () => {
      productsRepository.findById = (async (id: string) => {
        if (id === PRODUCT_ID_OOS) {
          return {
            id: PRODUCT_ID_OOS,
            title: 'Chemistry Lab Manual Class 12',
            status: 'out_of_stock',
            mrp: '250.00',
            sellingPrice: '250.00',
          };
        }
        return null;
      }) as any;

      await assert.rejects(
        async () => {
          await ordersService.createOrder({
            userId: CUSTOMER_USER_ID,
            paymentMethod: 'UPI',
            items: [{ productId: PRODUCT_ID_OOS, quantity: 1 }],
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '123 Main Street',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '395001',
            },
          });
        },
        {
          name: 'BusinessRuleError',
          message: 'Product "Chemistry Lab Manual Class 12" is currently unavailable (out of stock)',
        }
      );
    });

    it('rejects order creation when product ID does not exist in catalog', async () => {
      productsRepository.findById = (async () => null) as any;

      await assert.rejects(
        async () => {
          await ordersService.createOrder({
            userId: CUSTOMER_USER_ID,
            paymentMethod: 'UPI',
            items: [{ productId: 'a0000000-0000-4000-8000-000000000099', quantity: 1 }],
            shippingAddress: {
              recipientName: 'Aarav Patel',
              recipientPhone: '9876543210',
              addressLine1: '123 Main Street',
              city: 'Surat',
              state: 'Gujarat',
              pincode: '395001',
            },
          });
        },
        (err: any) => {
          assert.strictEqual(err.name, 'NotFoundError');
          assert.match(err.message, /Product with identifier 'a0000000-0000-4000-8000-000000000099' not found/);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 4. Preserving Legitimate Branch-Linked Institutional Orders
  // --------------------------------------------------------------------------
  describe('Preserving Branch-Linked Institutional Orders', () => {
    it('validates branch and records branchId when branch is provided', async () => {
      let branchValidationCalled = false;
      let capturedTxInput: any = null;

      branchesRepository.findById = (async (id: string) => {
        if (id === BRANCH_ID_KHARACH) {
          branchValidationCalled = true;
          return {
            id: BRANCH_ID_KHARACH,
            name: 'The Aditya Birla Public School, Kharach',
            code: 'ABPS-KHA',
            status: 'active',
          };
        }
        return null;
      }) as any;

      productsRepository.findById = (async (id: string) => ({
        id,
        title: 'Science Exemplar Class 10',
        mrp: '200.00',
        sellingPrice: '180.00',
        status: 'in_stock',
        isAbpsApproved: true,
        categoryIsActive: true,
      })) as any;

      ordersRepository.createOrderTx = (async (input: any) => {
        capturedTxInput = input;
        return {
          id: ORDER_ID_BRANCH,
          ...input,
        };
      }) as any;

      const result = await ordersService.createOrder({
        userId: CUSTOMER_USER_ID,
        branchId: BRANCH_ID_KHARACH,
        paymentMethod: 'UPI',
        shippingAddress: {
          recipientName: 'School Coordinator',
          recipientPhone: '9876543210',
          addressLine1: 'Campus Receiving Gate',
          city: 'Kharach',
          state: 'Gujarat',
          pincode: '394120',
        },
        items: [{ productId: PRODUCT_ID_1, quantity: 5 }],
      });

      assert.strictEqual(branchValidationCalled, true);
      assert.strictEqual(capturedTxInput.branchId, BRANCH_ID_KHARACH);
      assert.strictEqual(result.id, ORDER_ID_BRANCH);
    });

    it('rejects order creation if an invalid or non-existent branchId is passed', async () => {
      branchesRepository.findById = (async () => null) as any;

      await assert.rejects(
        async () => {
          await ordersService.createOrder({
            userId: CUSTOMER_USER_ID,
            branchId: 'b0000000-0000-4000-8000-000000000099',
            paymentMethod: 'UPI',
            shippingAddress: {
              recipientName: 'School Coordinator',
              recipientPhone: '9876543210',
              addressLine1: 'Campus Receiving Gate',
              city: 'Kharach',
              state: 'Gujarat',
              pincode: '394120',
            },
            items: [{ productId: PRODUCT_ID_1, quantity: 1 }],
          });
        },
        (err: any) => {
          assert.strictEqual(err.name, 'NotFoundError');
          assert.match(err.message, /Branch with identifier 'b0000000-0000-4000-8000-000000000099' not found/);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 5. Null-Branch Order Querying & Frontend Mapping
  // --------------------------------------------------------------------------
  describe('Null-Branch Order Retrieval & Left Joins', () => {
    it('mapApiOrderToFrontend defaults branchName to Direct Delivery when branchId is null', () => {
      const apiOrderWithoutBranch = {
        id: ORDER_ID_INDEPENDENT,
        orderNumber: 'ABPS-ORD-2026-9001',
        userId: CUSTOMER_USER_ID,
        customerName: 'Aarav Patel',
        customerEmail: 'aarav@gmail.com',
        customerPhone: '9876543210',
        branchId: null,
        branchName: null,
        branchCode: null,
        subtotalAmount: '630.00',
        totalAmount: '630.00',
        status: 'Pending',
        paymentStatus: 'Paid',
        paymentMethod: 'UPI',
        shippingAddress: {
          recipientName: 'Aarav Patel',
          recipientPhone: '9876543210',
          addressLine1: '402 Shanti Nilayam',
          city: 'Ahmedabad',
          state: 'Gujarat',
          pincode: '380001',
        },
        items: [],
      };

      const mapped = mapApiOrderToFrontend(apiOrderWithoutBranch);

      assert.strictEqual(mapped.id, ORDER_ID_INDEPENDENT);
      assert.strictEqual(mapped.branchId, undefined);
      assert.strictEqual(mapped.branchName, 'Direct Delivery');
      assert.strictEqual(mapped.branchCode, undefined);
      assert.strictEqual(mapped.deliveryAddress.city, 'Ahmedabad');
      assert.strictEqual(mapped.deliveryAddress.state, 'Gujarat');
      assert.strictEqual(mapped.deliveryAddress.pincode, '380001');
    });

    it('isRealOrderEligible qualifies orders without branchId for real database persistence', () => {
      // Independent order with null branchId
      assert.strictEqual(
        isRealOrderEligible({
          userId: CUSTOMER_USER_ID,
          branchId: null,
          items: [{ product: { id: PRODUCT_ID_1 } }],
        }),
        true
      );

      // Independent order with undefined branchId
      assert.strictEqual(
        isRealOrderEligible({
          userId: CUSTOMER_USER_ID,
          branchId: undefined,
          items: [{ product: { id: PRODUCT_ID_1 } }],
        }),
        true
      );

      // Institutional order with valid branch UUID
      assert.strictEqual(
        isRealOrderEligible({
          userId: CUSTOMER_USER_ID,
          branchId: BRANCH_ID_KHARACH,
          items: [{ product: { id: PRODUCT_ID_1 } }],
        }),
        true
      );

      // Rejects mock branch string if present
      assert.strictEqual(
        isRealOrderEligible({
          userId: CUSTOMER_USER_ID,
          branchId: 'b1',
          items: [{ product: { id: PRODUCT_ID_1 } }],
        }),
        false
      );
    });
  });

  // --------------------------------------------------------------------------
  // 6. Security, Authorization & Tenant Scoping
  // --------------------------------------------------------------------------
  describe('Security & Staff Authorization on Independent Orders', () => {
    it('restricts branch_admin and warehouse staff from accessing independent direct orders (null branchId)', async () => {
      ordersRepository.findById = (async (id: string) => {
        if (id === ORDER_ID_INDEPENDENT) {
          return {
            id: ORDER_ID_INDEPENDENT,
            userId: CUSTOMER_USER_ID,
            branchId: null, // No branch
            status: 'Pending',
          };
        }
        return null;
      }) as any;

      const staffCtx: AuthContext = {
        userId: 'staff-uuid-1',
        email: 'staff@kharach.abps.edu',
        role: 'branch_admin',
        branchId: BRANCH_ID_KHARACH,
        isStaff: true,
      };

      // Branch admin cannot access order with null branchId (tenant boundary enforced)
      await assert.rejects(
        async () => {
          await ordersService.getOrderById(ORDER_ID_INDEPENDENT, staffCtx);
        },
        {
          name: 'ForbiddenError',
          message: 'You do not have permission to view orders for this branch',
        }
      );
    });

    it('permits global admin to view and manage independent orders without branch', async () => {
      ordersRepository.findById = (async (id: string) => {
        if (id === ORDER_ID_INDEPENDENT) {
          return {
            id: ORDER_ID_INDEPENDENT,
            userId: CUSTOMER_USER_ID,
            branchId: null,
            status: 'Pending',
          };
        }
        return null;
      }) as any;

      const adminCtx: AuthContext = {
        userId: 'admin-uuid-1',
        email: 'superadmin@abps.edu',
        role: 'admin',
        isStaff: true,
      };

      const order = await ordersService.getOrderById(ORDER_ID_INDEPENDENT, adminCtx);
      assert.strictEqual(order.id, ORDER_ID_INDEPENDENT);
      assert.strictEqual(order.branchId, null);
    });

    it('permits the customer who placed the independent order to view their order', async () => {
      ordersRepository.findById = (async (id: string) => {
        if (id === ORDER_ID_INDEPENDENT) {
          return {
            id: ORDER_ID_INDEPENDENT,
            userId: CUSTOMER_USER_ID,
            branchId: null,
            status: 'Pending',
          };
        }
        return null;
      }) as any;

      const ownerCtx: AuthContext = {
        userId: CUSTOMER_USER_ID,
        email: 'customer@personal.com',
        role: 'customer',
        isStaff: false,
      };

      const otherCustomerCtx: AuthContext = {
        userId: OTHER_CUSTOMER_ID,
        email: 'other@personal.com',
        role: 'customer',
        isStaff: false,
      };

      // Owner customer can access
      const order = await ordersService.getOrderById(ORDER_ID_INDEPENDENT, ownerCtx);
      assert.strictEqual(order.id, ORDER_ID_INDEPENDENT);

      // Different customer is forbidden
      await assert.rejects(
        async () => {
          await ordersService.getOrderById(ORDER_ID_INDEPENDENT, otherCustomerCtx);
        },
        {
          name: 'ForbiddenError',
          message: 'You do not have permission to view this order',
        }
      );
    });
  });
});
